// Run-level PR babysitter wiring: durable claim/unclaim in the run doc's notifiedKeys ledger,
// open-GitHub-PR target selection, the disabled/close gates (zero gh calls), delivery to the
// running milestone as external evidence (never user steering), and pruning once closed.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { nodeModels } from "../testing/nodemodels.ts";
import { createRunEngine, RunDoc, setIsolationSettingsProvider } from "./run.ts";
import { EXTERNAL_TURN, STEER_PREFIX } from "./items.ts";
import type { GhRunner } from "./github.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(20);
  }
}

let dir: string;
let dataDir: string;
let harness: Harness | undefined;
let storage: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
let run: ReturnType<typeof createRunEngine> | undefined;
let ghCalls: string[][];
let prPayload: Record<string, unknown>;
let inlinePayload: unknown[];
let enabled: boolean;
let flipOffDuringFetch: boolean;
let ghDelayMs: number;
let ghActive: number;
let ghMaxActive: number;
let hangModel: { provider: string; modelId: string };

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-babysitter-data-"));
  dir = mkdtempSync(join(tmpdir(), "graphview-babysitter-"));
  ghCalls = [];
  enabled = false;
  flipOffDuringFetch = false;
  ghDelayMs = 0;
  ghActive = 0;
  ghMaxActive = 0;
  inlinePayload = [];
  prPayload = {
    state: "OPEN", headRefOid: "abc", createdAt: "2025-12-31T00:00:00Z", reviews: [],
    // predates PR creation: seeded on first poll, never delivered
    comments: [{ author: { login: "human" }, body: "old feedback", createdAt: "2025-12-01T00:02:00Z" }],
    statusCheckRollup: [],
  };
  const ghRunner: GhRunner = async (argv) => {
    ghCalls.push(argv);
    ghActive++;
    ghMaxActive = Math.max(ghMaxActive, ghActive);
    try {
      if (ghDelayMs) await sleep(ghDelayMs);
      if (flipOffDuringFetch) { flipOffDuringFetch = false; enabled = false; }
      return { ok: true, code: 0, stdout: JSON.stringify(argv[0] === "api" ? inlinePayload : prPayload), stderr: "" };
    } finally { ghActive--; }
  };
  const { models, model } = nodeModels();
  hangModel = model;
  storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  run = createRunEngine({
    projectDir: dir, context: BACKGROUND_CONTEXT,
    worktreeRoot: join(dataDir, "worktrees"), dataDir, ghRunner,
  });
  run.api.setHarness(harness);
  setIsolationSettingsProvider(() => ({ prBackend: "github", hostReview: "ask", prBabysitter: enabled }));
});

afterEach(async () => {
  setIsolationSettingsProvider(() => ({ prBackend: "auto", hostReview: "ask" }));
  vi.restoreAllMocks();
  await run?.api.close().catch(() => {});
  await harness?.close(BACKGROUND_CONTEXT).catch(() => {});
  await storage?.close(BACKGROUND_CONTEXT).catch(() => {});
});

const milestoneNode = (id: string) => ({
  id, title: id, prompt: "DIRECTIVE: HANG", isolation: "host", kind: "milestone",
  input: { files: [] }, output: { files: [], summary: true },
});
function writeGraph(name: string): void {
  mkdirSync(join(dir, ".graph", name), { recursive: true });
  writeFileSync(join(dir, ".graph", name, "graph.json"), JSON.stringify({
    name, goal: "g", version: 1, nodes: [milestoneNode("m1"), milestoneNode("m2")], edges: [],
  }));
}
const openGithubPr = (number = 42) => ({
  backend: "github" as const, base: "main", head: "gv/g/main", headSha: "abc",
  state: "open" as const, number, url: `https://github.com/o/r/pull/${number}`,
});
async function seed(name: string, over: {
  pr?: Record<string, unknown> | null; keys?: Record<string, string>;
  m1?: Record<string, unknown>;
} = {}): Promise<void> {
  writeGraph(name);
  await harness!.commit(async (tx) => {
    const d = await tx.doc(RunDoc, name, name) as any;
    d.graphPr = over.pr === undefined ? openGithubPr() : over.pr;
    d.notifiedKeys = { ...(over.keys ?? {}) };
    d.nodes = {
      m1: { kind: "milestone", status: "running", seq: 1, conversationId: null, submitted: false, workspaceDir: dir, ...(over.m1 ?? {}) },
      m2: { kind: "milestone", status: "waiting", seq: 0, conversationId: null, workspaceDir: dir },
    };
  }, BACKGROUND_CONTEXT);
}
async function ledgerKeys(name: string): Promise<string[]> {
  const doc = await harness!.snapshot(RunDoc, name, BACKGROUND_CONTEXT) as any;
  return Object.keys(doc?.notifiedKeys ?? {}).sort();
}
const poll = (name: string) => run!.api.prBabysitterPoll!(name);

describe("run-level PR babysitter", () => {
  it("disabled means zero gh calls and an error, even for a graph with an open GitHub PR", async () => {
    await seed("g");
    const result = await poll("g");
    expect(result).toMatchObject({ delivered: 0, skipped: 0 });
    expect(result.error).toContain("disabled");
    expect(ghCalls).toHaveLength(0);
    expect(await ledgerKeys("g")).toEqual([]);
  });

  it("selects only open GitHub PRs, baseline-seeds on first poll, and unclaims durably on refused delivery so the next poll retries", async () => {
    enabled = true;
    await seed("local", { pr: { backend: "local", base: "main", head: "gv/local/main", headSha: "abc", state: "open" } });
    await seed("g"); // m1 running but no conversation: delivery is refused
    expect((await poll("local")).error).toContain("no open GitHub graph PR");
    expect(ghCalls).toHaveLength(0);

    const first = await poll("g");
    expect(ghCalls.length).toBeGreaterThan(0);
    expect(first).toMatchObject({ delivered: 0, seeded: 1 });
    expect(await ledgerKeys("g")).toEqual([expect.stringMatching(/^pr-babysitter:42:comment:/)]);

    (prPayload.comments as unknown[]).push({ author: { login: "human2" }, body: "new feedback", createdAt: "2026-01-01T00:09:00Z" });
    const refused = await poll("g");
    expect(refused.delivered).toBe(0);
    expect(refused.error).toContain("refused");
    expect(refused.error).toContain("will be retried on the next poll");
    expect(await ledgerKeys("g")).toHaveLength(1); // new event unclaimed durably, not lost
    const retried = await poll("g");
    expect(retried.delivered).toBe(0);
    expect(retried.error).toContain("refused");
    expect(await ledgerKeys("g")).toHaveLength(1);
  });

  it("prunes only the closed PR's pr-babysitter ledger keys (per-PR number) once it is no longer open", async () => {
    enabled = true;
    await seed("g", {
      pr: { ...openGithubPr(7), state: "merged" },
      keys: {
        "pr-babysitter:baseline:7": "2026-01-01T00:00:00.000Z",
        "pr-babysitter:7:review:abc": "2026-01-01T00:00:00.000Z",
        "pr-babysitter:review:abc": "2026-01-01T00:00:00.000Z", // legacy unnumbered key: pruned too
        "pr-babysitter:8:comment:xyz": "2026-01-01T00:00:00.000Z", // successor PR: must survive
        "pr-babysitter:baseline:8": "2026-01-01T00:00:00.000Z",
        "push:event-1": "2026-01-01T00:00:00.000Z",
      },
    });
    const result = await poll("g");
    expect(result.error).toContain("no open GitHub graph PR");
    expect(ghCalls).toHaveLength(0);
    expect(await ledgerKeys("g")).toEqual(["pr-babysitter:8:comment:xyz", "pr-babysitter:baseline:8", "push:event-1"]);
  });

  it("delivers new feedback to the running milestone as external evidence, without the user-steering prefix or a user entry", async () => {
    enabled = true;
    const conv = await harness!.createConversation({
      ownership: { kind: "ownerless" },
      agent: { model: hangModel as never, instructions: "DIRECTIVE: HANG", cwd: dir },
    }, BACKGROUND_CONTEXT);
    const convId = Number((conv as any).id);
    await conv.submit({ type: "input", content: "work" }, BACKGROUND_CONTEXT);
    await until("hanging conversation is busy", async () => {
      const live = await harness!.snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT) as any;
      return live?.run ? true : null;
    });
    try {
      await seed("g", { m1: { conversationId: convId, submitted: true } });
      expect(await poll("g")).toMatchObject({ delivered: 0, seeded: 1 }); // baseline only
      (prPayload.comments as unknown[]).push({ author: { login: "human2" }, body: "new feedback", createdAt: "2026-01-01T00:09:00Z" });
      expect(await poll("g")).toMatchObject({ delivered: 1, skipped: 1 });

      const inbox = await harness!.snapshot(InboxDoc, conv.id, BACKGROUND_CONTEXT) as any;
      const text = JSON.stringify(inbox?.items ?? []);
      expect(text).toContain("new feedback");
      expect(text).not.toContain(STEER_PREFIX.trim());
      const queued = (inbox?.items ?? []).find((i: any) => JSON.stringify(i).includes("new feedback"));
      expect(queued?.entry?.kind).toBe(EXTERNAL_TURN);
      expect(queued?.entry?.kind).not.toBe("app.user");
    } finally {
      await (conv as any).abort?.(BACKGROUND_CONTEXT).catch(() => {});
    }
  }, 30_000);

  it("makes no gh calls and delivers nothing after close()", async () => {
    enabled = true;
    await seed("g");
    expect(await poll("g")).toMatchObject({ delivered: 0, seeded: 1 });
    const callsBeforeClose = ghCalls.length;
    await run!.api.close();
    const result = await poll("g");
    expect(result.delivered).toBe(0);
    expect(result.error).toContain("closed");
    expect(ghCalls).toHaveLength(callsBeforeClose);
  });

  it("flipping the setting off during a pending fetch claims nothing, delivers nothing, and writes no ledger keys", async () => {
    enabled = true;
    flipOffDuringFetch = true;
    await seed("g");
    const result = await poll("g");
    expect(ghCalls.length).toBeGreaterThan(0); // the fetch really was in flight when it flipped
    expect(result.delivered).toBe(0);
    expect(result.error).toContain("stopped before delivery");
    expect(await ledgerKeys("g")).toEqual([]);
  });

  it("concurrent manual polls are serialized by the shared single-flight queue (gh calls never overlap)", async () => {
    enabled = true;
    ghDelayMs = 80;
    await seed("g");
    const [a, b] = await Promise.all([poll("g"), poll("g")]);
    expect(ghMaxActive).toBe(1);
    expect(a.delivered + b.delivered).toBe(0);
    // exactly one of the two polls seeded the pre-creation event; the other found it claimed
    expect((a.seeded ?? 0) + (b.seeded ?? 0)).toBe(1);
  });
});
