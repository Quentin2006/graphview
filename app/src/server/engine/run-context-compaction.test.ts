import { afterEach, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, UsageDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { NodeCompaction } from "../../shared/runstate.ts";
import { createEngine, type Engine } from "./engine.ts";
import { compactionDue, nextCompactionSlot, nodeUsageFromState, RunDoc } from "./run.ts";
import { setRunSettings } from "./settings.ts";

let engine: Engine | undefined;
const tempDirs: string[] = [];
afterEach(async () => {
  await engine?.close();
  engine = undefined;
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

const node: GraphNode = {
  id: "work", title: "Work", prompt: "Role: work", isolation: "host", input: { files: [] },
  output: { files: ["work.txt"], summary: true },
};
const graph: Graph = { name: "compact", goal: "compact the context", version: 1, nodes: [node], edges: [] };

/** Unique text so a test can prove the handoff lives in its file and not in the run view. */
const SECRET = "SECRET-HANDOFF";
const HANDOFF = `# Context handoff\n## Goal\nfinish the work ${SECRET}`;

const content = (m: Message | undefined) => typeof m?.content === "string" ? m.content :
  (m?.content ?? []).map((part) => part.type === "text" ? part.text : "").join("");
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

async function setup(respond: FauxResponseFactory) {
  const projectDir = mkdtempSync(join(tmpdir(), "gv-compact-project-"));
  const dataDir = mkdtempSync(join(tmpdir(), "gv-compact-data-"));
  tempDirs.push(projectDir, dataDir);
  vi.stubEnv("GRAPHVIEW_DATA_DIR", dataDir);
  const models = createModels();
  // A window big enough that pi-durable's own blocking threshold (window - reserveTokens) never fires;
  // 1% of it is a few hundred tokens, so the proactive threshold is crossed by the first turn.
  const faux = fauxProvider({ provider: "compact-test", models: [{ id: "default", contextWindow: 20_000, maxTokens: 1_000 }] });
  models.setProvider(faux.provider);
  faux.appendResponses(Array.from({ length: 200 }, () => respond));
  const m = faux.getModel();
  const model = { provider: m.provider, modelId: m.id };
  const dir = join(projectDir, ".graph", graph.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${m.provider}/${m.id}` }));
  const open = () => createEngine({ projectDir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  engine = await open();
  return {
    projectDir, dataDir, models,
    get run() { return engine!.run; },
    view: () => engine!.run.runView(graph.name),
    /** Close the engine without cleaning its dirs: the restart tests edit the stored run in between. */
    close: async () => { await engine!.close(); engine = undefined; },
    reopen: async () => { engine = await open(); },
  };
}

type Events = { handoffs: number; seeded: boolean; handoffTools?: string[]; nodeTools?: string[]; seededWith?: string };

/** Normal node work; a handoff request answers with `handoff` (null = a reply without the marker). */
function worker(events: Events, handoff: string | null = HANDOFF): FauxResponseFactory {
  return ({ messages }) => {
    const user = messages.findLastIndex((m) => m.role === "user");
    const prompt = content(messages[user]);
    if (prompt.includes("Context handoff requested")) {
      events.handoffs += 1;
      events.handoffTools = getCurrentTools(messages).map((t) => t.name);
      return fauxAssistantMessage(handoff ?? "Sorry, I cannot summarize right now.");
    }
    events.nodeTools = getCurrentTools(messages).map((t) => t.name);
    if (prompt.includes("# Handoff from your previous context")) {
      events.seeded = true;
      events.seededWith = prompt;
    }
    const tail = messages.slice(user + 1).filter((m) => m.role === "toolResult");
    if (!tail.length) return call("write", { path: "work.txt", content: "done" });
    if (tail.length === 1) return call("submit_output", { files: ["work.txt"], summary: "work done" });
    return fauxAssistantMessage("Done.");
  };
}

const settle = async (view: () => Promise<unknown>, times = 1) => {
  for (let i = 0; i < times; i++)
    await vi.waitFor(async () => expect((await view() as { nodes: Record<string, { status: string }> }).nodes.work.status).toBe("done"), { timeout: 3_000 });
};

/** Total tokens pi-durable recorded for one conversation. The engine must be closed first. */
async function storedUsage(dataDir: string, models: ReturnType<typeof createModels>, conversationId: number): Promise<number> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    const state = await harness.snapshot(UsageDoc, conversationId as never, BACKGROUND_CONTEXT);
    return state ? nodeUsageFromState(state).totalTokens : 0;
  } finally {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

/** Edit the stored run doc while no engine owns the storage. */
async function editRunDoc(dataDir: string, models: ReturnType<typeof createModels>, edit: (doc: any) => void): Promise<void> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    await harness.commit(async (tx) => edit(await tx.doc(RunDoc, graph.name, graph.name)), BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
    await storage.close(BACKGROUND_CONTEXT).catch(() => undefined);
  }
}

/** Persist an empty modelTools filter on a conversation while no engine owns the storage. */
async function clearModelTools(dataDir: string, models: ReturnType<typeof createModels>, conversationId: number): Promise<void> {
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try {
    const conv = await harness.conversation(conversationId as never, BACKGROUND_CONTEXT);
    if (conv) await conv.configure({ modelTools: [] }, BACKGROUND_CONTEXT);
  } finally {
    await harness.close(BACKGROUND_CONTEXT).catch(() => {});
    await storage.close(BACKGROUND_CONTEXT).catch(() => {});
  }
}

it("compacts a continuing conversation into a handoff and seeds a fresh one", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  const firstConv = (await fixture.view())!.nodes.work.conversationId;

  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);
  // The node turning done is not the end of the bookkeeping: the settled submission's usage refresh
  // happens in a later scheduler pass. Snapshot only once the run itself closed.
  await vi.waitFor(async () => expect((await fixture.view())!.status).toBe("done"), { timeout: 5_000 });

  const v = (await fixture.view())!;
  const secondConv = v.nodes.work.conversationId;
  expect(secondConv).not.toBe(firstConv);
  expect(v.nodes.work.compactions).toHaveLength(1);
  expect(v.nodes.work.compactions![0]).toMatchObject({
    status: "done", attempt: 2, handoffFile: `.graph/${graph.name}/handoff/work.md`,
  });
  expect(events).toMatchObject({ handoffs: 1, seeded: true });
  // The handoff turn is offered no tools (a tool call it cannot complete would park the turn);
  // normal node turns keep the node's toolset.
  expect(events.handoffTools).toEqual([]);
  expect(events.nodeTools).toEqual(expect.arrayContaining(["write", "submit_output"]));
  expect(readFileSync(join(fixture.projectDir, ".graph", graph.name, "handoff", "work.md"), "utf8")).toContain(SECRET);
  // The full handoff text stays in that file: it is not part of the run record or the client view.
  expect(JSON.stringify(v)).not.toContain(SECRET);
  expect((v.nodes.work.compactions![0] as { handoff?: string }).handoff).toBeUndefined();

  // Usage folding: the final mirror is exactly the sum of the two conversations, each counted once.
  await fixture.close();
  expect(v.nodes.work.usage?.totalTokens)
    .toBe(await storedUsage(fixture.dataDir, fixture.models, firstConv!) + await storedUsage(fixture.dataDir, fixture.models, secondConv!));
});

it("keeps the conversation when the model returns no handoff, and records the failure", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events, null));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  const firstConv = (await fixture.view())!.nodes.work.conversationId;

  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);

  const v = (await fixture.view())!;
  expect(v.nodes.work.conversationId).toBe(firstConv);
  expect(v.nodes.work.compactions).toHaveLength(1);
  expect(v.nodes.work.compactions![0]).toMatchObject({ status: "failed", error: "the model did not return a handoff" });
  expect(events).toMatchObject({ handoffs: 1, seeded: false });
  expect(existsSync(join(fixture.projectDir, ".graph", graph.name, "handoff", "work.md"))).toBe(false);
});

it("does not compact when the setting is 0", async () => {
  setRunSettings({ contextCompactPercent: 0 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  const firstConv = (await fixture.view())!.nodes.work.conversationId;

  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);

  const v = (await fixture.view())!;
  expect(v.nodes.work.conversationId).toBe(firstConv);
  expect(v.nodes.work.compactions ?? []).toHaveLength(0);
  expect(events).toMatchObject({ handoffs: 0, seeded: false });
});

it("re-seeds the handoff from its file after a restart in the discard window", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);
  expect(events.handoffs).toBe(1);
  expect((await fixture.view())!.nodes.work.compactions![0]!.status).toBe("done");

  // The crash window: the discard commit landed (conversation cleared, fresh next) but the fresh
  // conversation never started. Nothing is in memory after a restart.
  await fixture.close();
  await editRunDoc(fixture.dataDir, fixture.models, (d) => {
    d.status = "paused";
    const r = d.nodes.work;
    r.status = "running";
    r.conversationId = null;
    r.freshNext = true;
    r.handoffPending = true;
    r.conversationStarted = false;
    r.submitted = false;
    r.finishedAt = null;
    r.seq += 1;
    r.notifyKey = `node.work.${r.seq}`;
  });
  events.seeded = false;
  events.seededWith = undefined;
  await fixture.reopen();
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect((await fixture.view())?.nodes.work.status).toBe("done"), { timeout: 5_000 });

  expect(events.seeded).toBe(true);
  expect(events.seededWith).toContain(SECRET);
});

it("does not re-seed a handoff after a rewind discards the conversation", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);
  expect(events.handoffs).toBe(1);
  expect(events.seeded).toBe(true);

  // A rewind keeps the attempt, discards the conversation and restores the files: the earlier
  // handoff describes work the rewind just removed, so the next start must not be seeded with it.
  await fixture.close();
  await editRunDoc(fixture.dataDir, fixture.models, (d) => {
    d.status = "paused";
    const r = d.nodes.work;
    r.status = "running";
    r.conversationId = null;
    r.freshNext = true;
    r.conversationStarted = false;
    r.submitted = false;
    r.finishedAt = null;
    r.seq += 1;
    r.notifyKey = `node.work.${r.seq}`;
  });
  events.seeded = false;
  events.seededWith = undefined;
  await fixture.reopen();
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect((await fixture.view())?.nodes.work.status).toBe("done"), { timeout: 5_000 });

  expect(events.seeded).toBe(false);
});

it("clears an empty modelTools filter left by a crashed handoff", async () => {
  setRunSettings({ contextCompactPercent: 0 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  const conv = (await fixture.view())!.nodes.work.conversationId!;

  // The crash window: the handoff persisted modelTools: [] and the process died before the restore.
  await fixture.close();
  await clearModelTools(fixture.dataDir, fixture.models, conv);
  await fixture.reopen();

  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);
  expect(events.nodeTools).toEqual(expect.arrayContaining(["write", "submit_output"]));
});

it("keeps host paths out of compaction errors", async () => {
  setRunSettings({ contextCompactPercent: 1 });
  const events: Events = { handoffs: 0, seeded: false };
  const fixture = await setup(worker(events));
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  await settle(fixture.view);
  // A file where the handoff directory belongs: the write fails with an absolute host path.
  writeFileSync(join(fixture.projectDir, ".graph", graph.name, "handoff"), "not a directory");

  expect((await fixture.run.retryNode(graph.name, "work")).ok).toBe(true);
  await settle(fixture.view);

  const failed = (await fixture.view())!.nodes.work.compactions![0]!;
  expect(failed.status).toBe("failed");
  expect(failed.error).toContain("cannot write the handoff file");
  expect(failed.error).not.toContain(fixture.projectDir);
});

it("reuses an interrupted handoff's id after a restart and stops at the per-attempt cap", () => {
  const c = (id: string, attempt: number, status: NodeCompaction["status"]): NodeCompaction => ({
    id, at: "2026-01-01T00:00:00.000Z", seq: 1, attempt, tokens: 1, contextWindow: 1, status,
  });
  // A running entry is the interrupted handoff: same id and ordinal, so the same request id is admitted again.
  expect(nextCompactionSlot([c("1.1", 1, "running")], 1, 1)).toMatchObject({ id: "1.1", ordinal: 1 });
  // The cap counts every recorded entry of the attempt (done or failed): no third handoff.
  expect(nextCompactionSlot([c("1.1", 1, "done"), c("1.2", 1, "failed")], 1, 1)).toBeNull();
  // A running entry is the same handoff, never a third: it is not blocked by the cap.
  expect(nextCompactionSlot([c("1.1", 1, "done"), c("1.2", 1, "running")], 1, 1)).toMatchObject({ id: "1.2", ordinal: 2 });
  // A new attempt starts over.
  expect(nextCompactionSlot([c("1.1", 1, "done"), c("1.2", 1, "done")], 2, 2)).toMatchObject({ id: "2.1", ordinal: 1 });
});

it("never compacts when the percent is off or the model window is unknown", () => {
  expect(compactionDue(10_000, 20_000, 0)).toBe(false);
  expect(compactionDue(10_000, 0, 50)).toBe(false);
  expect(compactionDue(10_000, undefined, 50)).toBe(false);
  expect(compactionDue(9_999, 20_000, 50)).toBe(false);
  expect(compactionDue(10_000, 20_000, 50)).toBe(true);
});
