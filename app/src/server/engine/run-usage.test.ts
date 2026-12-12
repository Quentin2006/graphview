// Token-usage accounting: the UsageDoc mirror on LiveNode/LiveRunState, the fresh-retry fold-in,
// and the tokenStopAt budget pause at settle boundaries.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { emptyNodeUsage, budgetLevel, costStopNote, graphNodeUsage, normalizeRunDoc, RunDoc, subNodeUsage, tokenStopNote } from "./run.ts";
import { setRunSettings, runSettings } from "./settings.ts";
import { projectDataDir } from "./paths.ts";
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

/** A faux model driven by `DIRECTIVE: a;b;c` in the node prompt (WRITE/SUBMIT), as in run-resume.test.ts. */
function directiveModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c)
    ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const outputs = (first: string): string[] => (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "")
    .split("\n").map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs(first), summary: "done" }), { stopReason: "toolUse" });
    if (action?.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

let dir: string, dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;
let faux: ReturnType<typeof directiveModels>;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-usage-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_RESUME_DELAYS_MS = "[10,10,10,10,10]";
});
afterEach(async () => {
  vi.restoreAllMocks();
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_RESUME_DELAYS_MS", "GV_TEST_HOST_ISOLATION"]) delete process.env[k];
});

const agent = (id: string, directive: string, outputs: string[], check?: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: [] },
  output: { files: outputs, summary: true, ...(check ? { check } : {}) },
});
const graphOf = (nodes: GraphNode[], settings: Record<string, number> = {}): Graph => {
  setRunSettings({ maxAttempts: 5, parallelCap: 2, ...settings });
  return { name: "g", goal: "usage", version: 1, nodes, edges: [] };
};

async function setup(graph: Graph) {
  faux = directiveModels();
  dir = mkdtempSync(join(tmpdir(), "graphview-usage-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${faux.model.provider}/${faux.model.modelId}` }, null, 2));
  engine = await createEngine({ projectDir: dir, dataDir, models: faux.models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: faux.model });
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: await res.json() as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name: string, ms = 30_000) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);

describe("token usage mirror", () => {
  it("the budget-stop note says running nodes were aborted (the pause really interrupts them)", () => {
    const note = tokenStopNote(150, 100);
    expect(note).toContain("Token budget stop reached: 150 tokens used (limit 100)");
    expect(note).toMatch(/paused.*aborted/);
    expect(note).not.toMatch(/not interrupted/);
  }, 60_000);

  it("the cost budget note names the dollar total and limit", () => {
    const note = costStopNote(12.345, 10);
    expect(note).toContain("Cost budget stop reached: $12.35 used (limit $10.00)");
    expect(note).toMatch(/paused.*aborted/);
  });

  it("budgetLevel treats cost like tokens and keeps a latched stop latched", () => {
    const usage = { ...emptyNodeUsage(), known: true, totalTokens: 5, costTotal: 3 };
    const limits = { tokenWarnAt: 0, tokenStopAt: 0, costWarnAt: 2, costStopAt: 0 };
    expect(budgetLevel(usage, limits)).toBe("warn");
    expect(budgetLevel(usage, { ...limits, costWarnAt: 0, costStopAt: 2 })).toBe("stop");
    expect(budgetLevel(usage, { ...limits, costWarnAt: 0, costStopAt: 0 })).toBeUndefined();
    // The latch survives a raised limit until the setting changes; it never downgrades to warn.
    expect(budgetLevel(usage, { ...limits, costWarnAt: 2, costStopAt: 10 }, true)).toBe("stop");
    expect(budgetLevel(null, limits)).toBeUndefined();
  });

  it("derives the cost latch limit from a stop note written before the flag existed", () => {
    const doc = normalizeRunDoc({ notes: [costStopNote(12.345, 10)] }, "/home/user");
    expect(doc!.costStopLatched).toBe(true);
    expect(doc!.costStopLatchedAt).toBe(10);
  });

  it("counts only the Architect usage after the run's baseline", () => {
    const base = { ...emptyNodeUsage(), known: true, totalTokens: 20, costTotal: 2 };
    const current = { ...emptyNodeUsage(), known: true, totalTokens: 35, costTotal: 3.5 };
    expect(subNodeUsage(current, base)).toMatchObject({ totalTokens: 15, costTotal: 1.5, known: true });
    // A replaced conversation can read lower than the baseline; counters never go negative.
    expect(subNodeUsage(base, current)).toMatchObject({ totalTokens: 0, costTotal: 0 });
  });

  it("graph totals include the Architect conversation", () => {
    const doc = normalizeRunDoc({
      nodes: { a: { status: "done", usage: { ...emptyNodeUsage(), known: true, totalTokens: 10, costTotal: 1 } } as any },
      architectUsage: { ...emptyNodeUsage(), known: true, totalTokens: 20, costTotal: 2 },
    }, "/home/user");
    expect(graphNodeUsage(doc!)).toMatchObject({ totalTokens: 30, costTotal: 3, known: true });
    // Without an Architect mirror the envelope is just the node records.
    expect(graphNodeUsage(normalizeRunDoc({ nodes: doc!.nodes })!)).toMatchObject({ totalTokens: 10, costTotal: 1 });
  });

  it("excludes Architect spend from before the run from the graph usage", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    const architectId = await engine!.createArchitect({ graphName: "g", model: faux.model });
    const metaDir = join(projectDataDir(dir), "graphs", "g");
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(join(metaDir, "architect.json"), JSON.stringify({ conversationId: architectId, goal: "usage", model: `${faux.model.provider}/${faux.model.modelId}` }));
    await engine!.sendMessage(architectId, "hello");
    await until("the Architect turn to settle", async () => {
      const r = await engine!.items(architectId);
      return !r.busy && r.items.some((i) => i.kind === "ai");
    });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    // The Architect turn happened before the run: its spend is the baseline, not part of this run's envelope.
    expect(done.usage!.totalTokens).toBe(done.nodes.a.usage!.totalTokens);
  }, 60_000);

  it("mirrors nonzero faux usage onto the done node and the graph totals", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    const usage = done.nodes.a.usage!;
    expect(usage).toBeDefined();
    expect(usage.known).toBe(true);
    expect(usage.totalTokens).toBeGreaterThan(0);
    expect(usage.output).toBeGreaterThan(0); // faux estimates output tokens; input stays 0
    const models = Object.values(usage.byModel);
    expect(models.length).toBeGreaterThan(0);
    // The mirror is internally the snapshot sums: totals equal the per-model breakdown.
    expect(usage.totalTokens).toBe(models.reduce((s, m) => s + m.totalTokens, 0));
    expect(usage.input).toBe(models.reduce((s, m) => s + m.input, 0));
    expect(usage.output).toBe(models.reduce((s, m) => s + m.output, 0));
    expect(done.usage?.totalTokens).toBe(usage.totalTokens);
    expect(done.budget).toBeUndefined();
  }, 60_000);

  it("never-started nodes carry no usage", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])]));
    const before = await view("g");
    expect(before?.nodes.a?.usage).toBeUndefined();
  }, 60_000);

  it("a fresh retry folds the discarded conversation in instead of dropping its usage", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT; SUBMIT", ["result.txt"], "node bad-check.js")], { raiseAfter: 1 }));
    writeFileSync(join(dir, "bad-check.js"), "process.exit(1);\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await waitDone("g");
    expect(failed.nodes.a.status).toBe("held");
    const firstTotal = failed.nodes.a.usage?.totalTokens ?? 0;
    expect(firstTotal).toBeGreaterThan(0);
    const firstConv = failed.nodes.a.conversationId;

    expect((await post("/api/graphs/g/nodes/a/retry", { fresh: true })).status).toBe(200);
    writeFileSync(join(dir, "bad-check.js"), "process.exit(0);\n");
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.conversationId).not.toBe(firstConv);
    // Archived fold + the new conversation: the total can only grow from the discarded trial.
    expect(done.nodes.a.usage!.totalTokens).toBeGreaterThanOrEqual(firstTotal);
    expect(done.nodes.a.usage!.byModel).toBeDefined();
  }, 60_000);

  it("tokenStopAt pauses the run after the first node settles past the limit", async () => {
    const graph = graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], { parallelCap: 1, tokenStopAt: 1 });
    await setup(graph);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const paused = await until("run paused by token budget", async () => {
      const v = await view("g");
      return v?.status === "paused" ? v : null;
    });
    expect(paused.nodes.a.status).toBe("done");
    expect(paused.nodes.a.usage!.totalTokens).toBeGreaterThan(1);
    expect(paused.nodes.a.budget).toBe("stop");
    expect(paused.nodes.b.status).toBe("waiting");
    expect(paused.budget).toBe("stop");
    expect(paused.notes?.some((n) => n.startsWith("Token budget stop reached:") && /aborted/.test(n))).toBe(true);
    // The pause is once-only: asking again (or the deferred pause re-firing) must not error or duplicate the note.
    expect((await post("/api/graphs/g/run/pause")).status).toBe(409);
    const again = await view("g");
    expect(again?.notes?.filter((n) => n.startsWith("Token budget stop reached:"))).toHaveLength(1);
  }, 60_000);

  it("raising or disabling tokenStopAt releases the latched stop", async () => {
    await setup(graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], { parallelCap: 1, tokenStopAt: 1 }));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const paused = await until("run paused by token budget", async () => {
      const v = await view("g");
      return v?.status === "paused" ? v : null;
    });
    expect(paused.budget).toBe("stop");

    // Raising the limit above the mirrored total: the latch belongs to the old limit.
    setRunSettings({ tokenStopAt: (paused.nodes.a.usage?.totalTokens ?? 1) + 1 });
    expect((await view("g"))?.budget).toBeUndefined();

    // Disabling it and running to completion must not report a stop either.
    setRunSettings({ tokenStopAt: 0 });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.status).toBe("done");
    expect(done.budget).toBeUndefined();
  }, 60_000);

  it("refreshing unchanged usage opens no commit per node (pauseRun refreshes all nodes)", async () => {
    // Seed a running doc whose nodes' usage mirror already equals archived + their
    // (absent) conversation snapshots, before any engine owns the storage.
    faux = directiveModels();
    dir = mkdtempSync(join(tmpdir(), "graphview-usage-"));
    const graph = graphOf([
      agent("a", "SUBMIT", ["a.txt"]), agent("b", "SUBMIT", ["b.txt"]), agent("c", "SUBMIT", ["c.txt"]),
    ]);
    mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
    writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${faux.model.provider}/${faux.model.modelId}` }, null, 2));
    const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    const seeded = await Harness.open(storage, { models: faux.models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      await seeded.commit(async (tx) => {
        const doc = await tx.doc(RunDoc, "g", "g") as any;
        doc.status = "running";
        doc.nodes = Object.fromEntries(["a", "b", "c"].map((id, i) => [id, {
          status: "done", conversationId: 41001 + i, seq: 1, notifyKey: `node.${id}.1`, submitted: true,
          usage: emptyNodeUsage(), usageArchived: emptyNodeUsage(),
        }]));
      }, BACKGROUND_CONTEXT);
    } finally {
      await seeded.close(BACKGROUND_CONTEXT);
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    }
    engine = await createEngine({ projectDir: dir, dataDir, models: faux.models, onPropose: async () => ({ ok: true, text: "stub" }) });
    app = createApp({ projectDir: dir, engine, defaultModel: faux.model });
    // Harness is a namespace object; the instance class behind Harness.open is
    // shared by the engine's harness, so spy on the prototype that owns commit.
    let proto: any = Object.getPrototypeOf(seeded);
    while (proto && !Object.prototype.hasOwnProperty.call(proto, "commit")) proto = Object.getPrototypeOf(proto);
    const commits = vi.spyOn(proto, "commit");
    expect((await engine.run.pauseRun("g")).ok).toBe(true); // pauseRun refreshes every node's usage first
    // The pause itself (and its lock reconcile) may commit; one refresh commit per
    // unchanged node on top of that is the bug.
    expect(commits.mock.calls.length).toBeLessThanOrEqual(3);
    const viewAfter = await view("g");
    expect(viewAfter?.status).toBe("paused");
    expect(viewAfter?.nodes.a.usage?.totalTokens).toBe(0);
  }, 60_000);

  it("a failing budget pause is retried until it lands instead of leaving the scheduler asleep", async () => {
    await setup(graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], { parallelCap: 1, tokenStopAt: 1 }));
    const realPause = engine!.run.pauseRun.bind(engine!.run);
    let fail = true;
    vi.spyOn(engine!.run, "pauseRun").mockImplementation((name: string) => fail ? Promise.reject(new Error("pause failed")) : realPause(name));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the token stop to latch", async () =>
      (await view("g"))?.notes?.some((n) => n.startsWith("Token budget stop reached:")) ?? false);
    // Let the fast attempts run out while the pause keeps failing: the schedule pass is asleep by then.
    await sleep(300);
    expect((await view("g"))?.status).toBe("running");
    fail = false;
    const paused = await until("the retried pause to land", async () => {
      const v = await view("g");
      return v?.status === "paused" ? v : null;
    }, 10_000);
    expect(paused.nodes.b.status).toBe("waiting");
  }, 60_000);

  it("a raised token limit wakes the scheduler instead of leaving it asleep", async () => {
    await setup(graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], { parallelCap: 1, tokenStopAt: 1 }));
    vi.spyOn(engine!.run, "pauseRun").mockImplementation(() => Promise.reject(new Error("pause failed")));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the token stop to latch", async () =>
      (await view("g"))?.notes?.some((n) => n.startsWith("Token budget stop reached:")) ?? false);
    // Let the fast attempts run out: the slow re-check is armed and the schedule pass is asleep.
    await sleep(300);
    expect((await view("g"))?.status).toBe("running");
    setRunSettings({ ...runSettings(), tokenStopAt: 0 }); // the limit is raised
    const done = await waitDone("g", 10_000);
    expect(done.nodes.b.status).toBe("done");
  }, 60_000);

  it("close() stops an in-flight budget re-check from re-arming a timer", async () => {
    await setup(graphOf([
      agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], { parallelCap: 1, tokenStopAt: 1 }));
    let pauseCalls = 0;
    let armingSlow = false;
    let slowCb: (() => void) | undefined;
    vi.spyOn(engine!.run, "pauseRun").mockImplementation(() => {
      pauseCalls += 1;
      if (pauseCalls === 3) armingSlow = true; // the next 1 s timer is the slow re-check
      return Promise.reject(new Error("pause failed"));
    });
    const delays: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: any, ms?: number, ...args: any[]) => {
      delays.push(ms ?? 0);
      if (ms === 1000 && armingSlow) { armingSlow = false; slowCb = () => fn(...args); }
      return realSetTimeout(fn, ms, ...args);
    }) as any);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("the token stop to latch", async () =>
      (await view("g"))?.notes?.some((n) => n.startsWith("Token budget stop reached:")) ?? false);
    await until("the slow re-check to be armed", () => slowCb, 5_000);
    slowCb!(); // start the slow re-check...
    await engine!.close(); // ...and close while it is in flight
    engine = undefined;
    const after = delays.length;
    await sleep(150);
    // Neither the fast (25 ms) nor the slow (1 s) budget timer may be re-armed after close().
    expect(delays.slice(after).filter((ms) => ms === 25 || ms === 1000)).toEqual([]);
  }, 60_000);

  it("tokenWarnAt marks node and graph budgets without pausing", async () => {
    await setup(graphOf([agent("a", "WRITE result.txt|ok; SUBMIT", ["result.txt"])], { tokenWarnAt: 1 }));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.a.status).toBe("done");
    expect(done.nodes.a.budget).toBe("warn");
    expect(done.budget).toBe("warn");
    expect(done.usage!.totalTokens).toBeGreaterThan(1);
  }, 60_000);
});
