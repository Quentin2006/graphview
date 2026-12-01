// Per-node PR + review + merge loop: approve, changes, GitHub backend via a fake gh,
// and a merge conflict handed back to the node agent.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { resetTestFakeGh, setIsolationSettingsProvider, testFakeGh } from "./run.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
  ? content.map((p: any) => p?.type === "text" ? p.text : "").join("") : "";

/** Node agents follow DIRECTIVE plans; reviewers submit the verdicts supplied by the test. */
function models(verdicts: string[]) {
  const faux = fauxProvider();
  const registry = createModels();
  registry.setProvider(faux.provider);
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const firstUser = textOf(msgs.find((m) => m.role === "user")?.content);
    if (sys.includes("Graphview reviewer")) {
      const round = Number(/Review round (\d+)/.exec(firstUser)?.[1] ?? 1);
      const verdict = verdicts[round - 1] ?? "approve";
      return fauxAssistantMessage(fauxToolCall("submit_review", {
        verdict: verdict.startsWith("changes") ? "changes" : "approve",
        comments: verdict.includes(":") ? verdict.slice(verdict.indexOf(":") + 1).trim() : `review round ${round}`,
      }), { stopReason: "toolUse" });
    }
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const outputs = [...firstUser.matchAll(/^- (.+)$/gm)].map((m) => m[1]!.trim());
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    if (!action) return fauxAssistantMessage("done.");
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6); const i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 500 }, () => reply as any));
  const m = faux.getModel();
  return { models: registry, model: { provider: m.provider, modelId: m.id } };
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

function git(args: string[], cwd = dir): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
}

const node = (id: string, directive: string, outputs: string[], review = true): GraphNode => ({
  id, title: `Node ${id}`, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true }, review,
});

async function setup(graph: Graph, verdicts: string[], opts: { github?: boolean; rounds?: number } = {}) {
  dataDir = mkdtempSync(join(tmpdir(), "gv-review-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_TEST_HOST_ISOLATION = "0";
  process.env.GV_TEST_FAKE_PODMAN = "1";
  dir = mkdtempSync(join(tmpdir(), "gv-review-"));
  git(["init", "-b", "main", "-q"]);
  git(["config", "user.name", "Review Test"]);
  git(["config", "user.email", "review@example.com"]);
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  git(["add", "-A"]); git(["commit", "-qm", "initial"]);
  if (opts.github) git(["remote", "add", "origin", "git@github.com:acme/repo.git"]);
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: "faux/faux-1" }, null, 2));
  const built = models(verdicts);
  setIsolationSettingsProvider(() => ({
    prBackend: opts.github ? "github" : "local", reviewRounds: opts.rounds ?? 3, reviewModel: null,
  }));
  if (opts.github) { process.env.GV_TEST_FAKE_GH = "1"; resetTestFakeGh(); }
  engine = await createEngine({ projectDir: dir, models: built.models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: built.model });
}

afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined; app = undefined;
  setIsolationSettingsProvider(() => ({ prBackend: "auto", reviewRounds: 3, reviewModel: null }));
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN", "GV_TEST_FAKE_GH"]) delete process.env[k];
  resetTestFakeGh();
});

const post = (path: string) => app!.request(path, { method: "POST" });
const view = async (name: string) => (await (await app!.request(`/api/graphs/${name}`)).json()).live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} done`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const graphOf = (nodes: GraphNode[]): Graph => ({ name: "rev", goal: "review", version: 1, parallelCap: 2, nodes, edges: [] });

describe("per-node PR review loop", () => {
  it("approves on the first round and records the PR", async () => {
    await setup(graphOf([node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]), ["approve: looks good"]);
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.reviewRounds).toBe(1);
    expect(done.nodes.a.pr?.rounds).toEqual([expect.objectContaining({ verdict: "approve", comments: "looks good" })]);
    expect(done.nodes.a.pr?.state).toBe("merged");
    expect(git(["log", "--oneline", "gv/rev/main"])).toMatch(/Node a/);
  }, 30_000);

  it("records requested changes and fails into the inbox when the last round is not approved", async () => {
    await setup(graphOf([node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]), ["changes: please write good"], { rounds: 1 });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("failed");
    expect(done.nodes.a.pr?.rounds).toEqual([expect.objectContaining({ verdict: "changes", comments: "please write good" })]);
    expect(done.nodes.a.pr?.state).toBe("open");
    expect(done.inbox.some((i) => i.kind === "failed" && i.node === "a")).toBe(true);
  }, 30_000);

  it("uses the GitHub backend with a fake gh when prBackend is github", async () => {
    await setup(graphOf([node("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]), ["approve: ok"], { github: true });
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await waitDone("rev");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.pr?.backend).toBe("github");
    expect(done.nodes.a.pr?.url).toBe("https://github.com/acme/repo/pull/42");
    const calls = testFakeGh().calls.map((c) => c.join(" "));
    expect(calls.some((c) => c.startsWith("pr create"))).toBe(true);
    expect(calls.some((c) => c.startsWith("pr review 42 --approve"))).toBe(true);
    expect(calls.some((c) => c.startsWith("pr merge 42"))).toBe(true);
  }, 30_000);

  it("reports a merge conflict on the node's PR and hands it back", async () => {
    await setup({ name: "rev", goal: "conflict", version: 1, parallelCap: 2,
      edges: [{ from: "a", to: "j", label: "a" }, { from: "b", to: "j", label: "b" }],
      nodes: [
        node("a", "WRITE shared.txt|from-a; SUBMIT", ["shared.txt"], false),
        node("b", "WRITE shared.txt|from-b; SUBMIT", ["shared.txt"], false),
        node("j", "WRITE result.txt|J; SUBMIT", ["result.txt"], false),
      ],
    }, []);
    expect((await post("/api/graphs/rev/run")).status).toBe(200);
    const done = await until("a conflicted PR", async () => {
      const v = await view("rev");
      return v && Object.values(v.nodes).some((n) => (n.pr as any)?.conflicted?.length) ? v : null;
    });
    const conflicted = Object.values(done.nodes).find((n) => (n.pr as any)?.conflicted?.length);
    expect(conflicted).toBeTruthy();
    expect((conflicted!.pr as any).conflicted).toContain("shared.txt");
    expect(done.nodes.a.pr?.state).toBe("merged");
    expect(readFileSync(join(dir, "seed.txt"), "utf8")).toBe("seed\n"); // the user's checkout was untouched
  }, 30_000);
});
