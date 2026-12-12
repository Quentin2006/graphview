// The Architect's control of the running graph: raises become hidden background turns, edit_graph changes the live
// graph, and every run-control action lands in the action log.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, expect, it, vi } from "vitest";
import type { ArchitectAction } from "../../shared/runstate.ts";
import type { Graph } from "../../shared/types.ts";
import { createApp } from "../app.ts";
import { createEditGraphHandler, writeArchitect } from "../architect.ts";
import { FileCredentialStore, writeNotifyWebhookUrl } from "./credentials.ts";
import { drainNotifyWebhooksForTests, RunDoc } from "./run.ts";
import { setRunSettings } from "./settings.ts";
import { agent, deliveryFixture, edge, graphOf, until } from "../testing/delivery.ts";
import { directiveModels } from "./directive-model.ts";
import { projectDataDir } from "./paths.ts";
import { SYSTEM_TURN } from "./items.ts";

let fixture: ReturnType<typeof deliveryFixture> | undefined;
let dataDir: string | undefined;
afterEach(async () => {
  await fixture?.dispose();
  fixture = undefined;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  setRunSettings(undefined);
});

const textOf = (c: unknown): string => typeof c === "string" ? c : Array.isArray(c) ? c.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";

/** A fixture with a scripted Architect: `seen` collects what it was told, `plan` sets the tool call it makes on its next turn. */
async function setup(graph: Graph, onPropose?: (conversationId: number, graph: unknown) => Promise<{ ok: boolean; text: string }>) {
  dataDir = mkdtempSync(join(tmpdir(), "gv-architect-control-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  const seen: string[] = [];
  let next: { name: string; args: unknown } | null = null;
  const architect = (ctx: { messages: Message[] }) => {
    const last = ctx.messages.at(-1)!;
    if (last.role === "toolResult") return fauxAssistantMessage("Handled.");
    seen.push(textOf(last.content));
    if (next) {
      const call = next;
      next = null;
      return fauxAssistantMessage(fauxToolCall(call.name, call.args as any), { stopReason: "toolUse" });
    }
    return fauxAssistantMessage("Noted.");
  };
  const built = directiveModels(architect);
  const f = deliveryFixture(graph, built);
  fixture = f;
  let architectId = -1;
  const open = () => f.open({
    graphOfConversation: async (id) => id === architectId ? graph.name : null,
    conversationOfGraph: async (name) => name === graph.name ? architectId : null,
    onEditGraph: createEditGraphHandler(f.repo),
    ...(onPropose ? { onPropose } : {}),
  });
  await open();
  architectId = await f.engine.createArchitect({ graphName: graph.name, model: built.model });
  /** Edit the stored run doc while the engine is closed (a simulated restart boundary). */
  const editDoc = async (edit: (doc: any) => void) => {
    const storage = await openNodeSqliteStorage(join(f.dataDir, "graphview.sqlite"));
    const harness = await Harness.open(storage, { models: built.models, registry: createRegistry() }, BACKGROUND_CONTEXT);
    try {
      await harness.commit(async (tx) => { edit(await tx.doc(RunDoc, graph.name, graph.name)); }, BACKGROUND_CONTEXT);
    } finally {
      await harness.close(BACKGROUND_CONTEXT).catch(() => {});
      await storage.close(BACKGROUND_CONTEXT).catch(() => {});
    }
  };
  return {
    fixture: f, seen, architectId, reopen: open, editDoc,
    plan: (name: string, args: unknown) => { next = { name, args }; },
    graphJson: () => JSON.parse(readFileSync(join(f.repo, ".graph", graph.name, "graph.json"), "utf8")) as Graph,
    /** The Architect's latest finished call of a tool. */
    tool: (name: string) => until(`${name} tool result`, async () => {
      const item = (await f.engine.items(architectId)).items.filter((i) => i.kind === "tool" && i.name === name && i.status !== "running").at(-1);
      return item?.kind === "tool" ? item : undefined;
    }),
  };
}

const broken = () => agent("bad", "SUBMIT", ["missing.txt"]); // declares an output it never writes: a contract violation
const fine = () => agent("ok", "WRITE ok.txt|fine; SUBMIT", ["ok.txt"]);

it("a raise queues a hidden background turn to the Architect and holds only that node", async () => {
  const t = await setup(graphOf([broken(), fine()]));
  await t.fixture.start();
  await t.fixture.inbox("bad", "raise");
  const told = await until("the Architect to be told", () => t.seen.find((s) => s.includes("background event")));
  expect(told).toContain('node "bad"');
  expect(told).toContain("contract");
  expect(told).toContain("NOT a message from the user");
  const run = await t.fixture.done();
  expect(run.nodes.bad.status).toBe("held");
  expect(run.nodes.ok.status).toBe("done"); // the other node kept running
  // not a user message: the chat shows no user item for it
  const items = (await t.fixture.engine.items(t.architectId)).items;
  expect(items.filter((i) => i.kind === "user")).toEqual([]);
  expect(SYSTEM_TURN).toBe("app.system");
  // the Architect's turn ended without resolving it: the raise goes to the user and the escalation is logged
  const handed = await until("the raise handed to the user", async () => (await t.fixture.view()).inbox.find((i) => i.reason === "contract" && i.to === "user"));
  expect(handed.resolved).toBe(false);
  const after = await t.fixture.view();
  expect(after.nodes.bad.status).toBe("held");
  expect(after.actions?.find((a) => a.tool === "notify_user")).toMatchObject({ title: expect.stringContaining("bad") });
});

it("does not queue auto-replan turns when the setting is off", async () => {
  const t = await setup(graphOf([agent("first", "WRITE first.txt|done; SUBMIT", ["first.txt"]), agent("next", "ASK keep going")], [edge("first", "next")]));
  setRunSettings({ replanOnDone: false });
  await t.fixture.start();
  await t.fixture.inbox("next", "question"); // first finished and next is waiting: the enabled test's exact trigger
  // An Architect turn would be admitted by now; give a wrong-setting enqueue the same chance before asserting none.
  await new Promise((resolve) => setTimeout(resolve, 500));
  // The inverse of the enabled test ("a completed node sends one hidden auto-replan turn"): same graph, same
  // waiting successor, only the setting differs, so this fails if the enqueue reads the wrong setting.
  expect(t.seen.some((s) => s.includes("auto-replan"))).toBe(false);
}, 20_000);

it("a completed node sends one hidden auto-replan turn and no user item", async () => {
  const t = await setup(graphOf([
    agent("first", "WRITE first.txt|done; SUBMIT", ["first.txt"]),
    agent("next", "ASK keep going"),
  ], [edge("first", "next")]));
  setRunSettings({ replanOnDone: true });
  await t.fixture.start();
  const told = await until("an auto-replan turn", () => t.seen.find((s) => s.includes("auto-replan")));
  expect(told).toContain("Completed node first");
  // The hidden turn is not an inbox item for the user.
  expect((await t.fixture.view()).inbox.filter((i) => i.node === "first" && !i.resolved)).toEqual([]);
}, 30_000);

it("a restart requeues an active replan once, then drops it after a second restart", async () => {
  const t = await setup(graphOf([
    agent("first", "WRITE first.txt|done; SUBMIT", ["first.txt"]),
    agent("next", "ASK keep going"),
  ], [edge("first", "next")]));
  setRunSettings({ replanOnDone: true });
  await t.fixture.start();
  await until("the first replan turn", () => t.seen.find((s) => s.includes("auto-replan")));
  await t.fixture.close();
  // Simulate a server restart while a claim was active.
  let seq = 1;
  await t.editDoc((doc) => {
    seq = doc.nodes.first.seq;
    doc.replan = { ...doc.replan, active: { id: "recovered-1", claimedAt: new Date().toISOString(), attempts: 0 }, pending: [{ node: "first", seq }], plans: 1 };
  });
  await t.reopen();
  const recovered = await until("the recovered claim", async () => {
    const v = await t.fixture.view();
    return v?.replan?.plans === 2 ? v : undefined;
  }, 20_000);
  expect(recovered.replan?.plans).toBe(2);
  await t.fixture.close();
  await t.editDoc((doc) => {
    doc.replan = { ...doc.replan, active: { id: "recovered-2", claimedAt: new Date().toISOString(), attempts: 1 }, pending: [{ node: "first", seq }], plans: 2 };
  });
  await t.reopen();
  const dropped = await until("the dropped batch", async () => {
    const v = await t.fixture.view();
    return v && !v.replan?.active && v.replan?.pending === 0 ? v : undefined;
  }, 20_000);
  expect(dropped.notes).toContain("An auto-replan batch was dropped after two server restarts while its Architect turn was active.");
}, 60_000);

it("a restart while the run is paused requeues its active replan, and Resume sends it", async () => {
  const t = await setup(graphOf([
    agent("first", "WRITE first.txt|done; SUBMIT", ["first.txt"]),
    agent("next", "ASK keep going"),
  ], [edge("first", "next")]));
  setRunSettings({ replanOnDone: true });
  await t.fixture.start();
  await until("the first replan turn", () => t.seen.find((s) => s.includes("auto-replan")));
  // The user pauses while that turn is active, then the server restarts.
  expect(await t.fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  await t.fixture.close();
  let seq = 1;
  await t.editDoc((doc) => {
    seq = doc.nodes.first.seq;
    doc.replan = { ...doc.replan, active: { id: "paused-claim", claimedAt: new Date().toISOString(), attempts: 0 }, pending: [{ node: "first", seq }], plans: 1 };
  });
  await t.reopen();
  // Reconcile drops the dead claim but keeps the batch queued: a paused run sends nothing.
  await until("the paused claim cleared", async () => {
    const v = await t.fixture.view();
    return v && !v.replan?.active && v.replan?.pending === 1 ? v : undefined;
  }, 20_000);
  expect(t.seen.filter((s) => s.includes("auto-replan"))).toHaveLength(1);
  const sent = t.seen.length;
  await t.fixture.start(); // Resume
  const turns = await until("the replan after Resume", () => {
    const seen = t.seen.slice(sent).filter((s) => s.includes("auto-replan"));
    return seen.length ? seen : undefined;
  }, 20_000);
  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain("Completed node first");
}, 60_000);

it("a held raise wins over queued replans, which coalesce into one turn after the raise is handed back", async () => {
  const t = await setup(graphOf([
    broken(),
    agent("first", "WRITE first.txt|done; SUBMIT", ["first.txt"]),
    agent("second", "WRITE second.txt|done; SUBMIT", ["second.txt"]),
    agent("next", "ASK keep going"),
  ], [edge("first", "next"), edge("second", "next")]));
  setRunSettings({ replanOnDone: true });
  // Hold the Architect's raise turn so both completions are queued meanwhile.
  t.plan("run_command", { command: "sleep 2", timeout: 10 });
  await t.fixture.start();
  await until("both nodes done", async () => {
    const v = await t.fixture.view();
    return v.nodes.first?.status === "done" && v.nodes.second?.status === "done";
  });
  expect((await t.fixture.view()).replan?.pending).toBe(2);
  expect(t.seen.some((s) => s.includes("auto-replan"))).toBe(false);
  expect(await t.fixture.engine.run.releaseNode("delivery", "bad")).toEqual({ ok: true });
  const replans = await until("the coalesced replan after the raise", () => {
    const seen = t.seen.filter((s) => s.includes("auto-replan"));
    return seen.length ? seen : undefined;
  }, 15_000);
  expect(replans).toHaveLength(1);
  expect(replans[0]).toContain("Completed node first");
  expect(replans[0]).toContain("Completed node second");
}, 30_000);

it("terminal attention does not double-fire while the Architect still holds the raise", async () => {
  const cfg = mkdtempSync(join(tmpdir(), "gv-architect-cfg-"));
  process.env.GRAPHVIEW_CONFIG_DIR = cfg;
  const bodies: any[] = [];
  vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init?: RequestInit) => { bodies.push(JSON.parse(String(init?.body))); return new Response("ok"); }));
  try {
    await writeNotifyWebhookUrl(new FileCredentialStore(join(cfg, "credentials.json")), "https://ntf.sh/topic");
    const t = await setup(graphOf([broken(), fine()]));
    // Keep the Architect's raise turn in flight so terminal attention is decided while it holds the item.
    t.plan("run_command", { command: "sleep 2", timeout: 10 });
    await t.fixture.start();
    const item = await t.fixture.inbox("bad", "raise");
    await t.fixture.done();
    await until("the raise handed to the user", async () => (await t.fixture.view()).inbox.find((i) => i.id === item.id && i.to === "user"));
    await drainNotifyWebhooksForTests();
    // One needs-you for the item (handBack), never a second terminal-attention one.
    expect(bodies.filter((b) => b.event === "needs-you").map((b) => b.id)).toEqual([item.id]);
  } finally {
    vi.unstubAllGlobals();
    delete process.env.GRAPHVIEW_CONFIG_DIR;
    rmSync(cfg, { recursive: true, force: true });
  }
});

it("a raise belongs to the user alone when the graph has no Architect", async () => {
  const f = deliveryFixture(graphOf([broken()]));
  fixture = f;
  await f.open({ conversationOfGraph: async () => null });
  await f.start();
  const item = await f.inbox("bad", "raise");
  expect((await f.done()).nodes.bad.status).toBe("held");
  await until("routed to the user", async () => (await f.view()).inbox.find((i) => i.id === item.id && i.to === "user"));
});

it("the Architect resolves a raise with release_node and the action is logged with its reasoning", async () => {
  const t = await setup(graphOf([broken()]));
  t.plan("release_node", { node: "bad", reasoning: "Try the node once more" });
  await t.fixture.start();
  const result = await t.tool("release_node");
  expect(result.status).toBe("done");
  const run = await until("the action in the run state", async () => { const v = await t.fixture.view(); return v.actions?.length ? v : undefined; });
  expect(run.actions![0]).toMatchObject({
    tool: "release_node", title: "Released node bad", reasoning: "Try the node once more", details: "",
    id: expect.any(String), time: expect.any(String),
  });
});

it("edit_graph rejects a changed goal and leaves graph.json and the log alone", async () => {
  const graph = graphOf([agent("a", "ASK keep going"), fine()]);
  const t = await setup(graph);
  await t.fixture.start();
  await t.fixture.inbox("a", "question");
  t.plan("edit_graph", { graph: { ...graph, goal: "A different goal", nodes: [fine()] }, reasoning: "Drop a" });
  await t.fixture.engine.sendMessage(t.architectId, "please edit");
  const result = await t.tool("edit_graph");
  expect(result.status).toBe("error");
  expect(result.result).toContain("may not change the graph's goal");
  expect(t.graphJson()).toMatchObject({ goal: "Delivery tests", version: 1 });
  expect(t.graphJson().nodes.map((n) => n.id)).toEqual(["a", "ok"]);
  const run = await t.fixture.view();
  expect(run.nodes.a.status).toBe("running");
  expect(run.actions ?? []).toEqual([]);
});

it("edit_graph applies a valid edit live: cancels a deleted running node, schedules the new one and logs it", async () => {
  const graph = graphOf([agent("a", "ASK keep going"), fine()]);
  const t = await setup(graph);
  const live: ArchitectAction[] = [];
  const stop = t.fixture.engine.run.watchActions(graph.name, (a) => live.push(a));
  await t.fixture.start();
  await t.fixture.inbox("a", "question");
  const next = { ...graph, nodes: [fine(), agent("d", "WRITE d.txt|new; SUBMIT", ["d.txt"])], edges: [] };
  t.plan("edit_graph", { graph: next, reasoning: "a is stuck asking; replace it with d" });
  await t.fixture.engine.sendMessage(t.architectId, "please edit");
  const result = await t.tool("edit_graph");
  expect(result.status).toBe("done");
  const run = await until("d done and a gone", async () => {
    const v = await t.fixture.view();
    return v.nodes.d?.status === "done" && !v.nodes.a ? v : undefined;
  });
  expect(Object.keys(run.nodes).sort()).toEqual(["d", "ok"]);
  expect(run.inbox.filter((i) => i.node === "a" && !i.resolved)).toEqual([]); // the cancelled node's question is gone
  expect(t.graphJson().nodes.map((n) => n.id)).toEqual(["ok", "d"]);
  expect(t.graphJson()).toMatchObject({ goal: "Delivery tests", version: 2 });
  expect((await t.fixture.done()).status).toBe("done");
  // the action log: durable in the run state, over the API, and live
  expect(run.actions).toHaveLength(1);
  expect(run.actions![0]).toMatchObject({
    tool: "edit_graph", title: "Removed node a; Added node d", reasoning: "a is stuck asking; replace it with d",
  });
  expect(run.actions![0]!.details).toContain("d");
  const app = createApp({ projectDir: t.fixture.repo, engine: t.fixture.engine });
  const response = await app.request(`/api/graphs/${graph.name}/run/actions`);
  expect(response.status).toBe(200);
  expect((await response.json() as { actions: ArchitectAction[] }).actions.map((a) => a.id)).toEqual([run.actions![0]!.id]);
  expect(live.map((a) => a.id)).toEqual([run.actions![0]!.id]);
  stop();
});

it("applying a proposal reconciles the run: added nodes start, removed nodes lose records and inbox items", { timeout: 30_000 }, async () => {
  const graph = graphOf([agent("a", "ASK keep going"), fine()]);
  const t = await setup(graph);
  await t.fixture.start();
  await t.fixture.inbox("a", "question");
  const raw = readFileSync(join(t.fixture.repo, ".graph", graph.name, "graph.json"), "utf8");
  const proposalDir = join(projectDataDir(t.fixture.repo), "graphs", graph.name);
  mkdirSync(proposalDir, { recursive: true });
  writeFileSync(join(proposalDir, "proposal.json"), JSON.stringify({
    graph: { ...(JSON.parse(raw) as Graph), version: 2, nodes: [fine(), agent("d", "WRITE d.txt|new; SUBMIT", ["d.txt"])], edges: [] },
    diff: [], createdAt: new Date().toISOString(),
    base: { version: 1, sha256: createHash("sha256").update(raw).digest("hex") },
  }, null, 2) + "\n");
  expect((await t.fixture.post("/proposal/approve", {})).status).toBe(200);
  const run = await until("d done and a gone after apply", async () => {
    const v = await t.fixture.view();
    return v.nodes.d?.status === "done" && !v.nodes.a ? v : undefined;
  });
  expect(Object.keys(run.nodes).sort()).toEqual(["d", "ok"]);
  expect(run.inbox.filter((i) => i.node === "a" && !i.resolved)).toEqual([]);
  expect((await t.fixture.done()).status).toBe("done");
});

it("starting a run resolves the inbox items of a node removed from graph.json", { timeout: 30_000 }, async () => {
  const graph = graphOf([broken(), agent("a", "ASK keep going"), fine()]);
  const t = await setup(graph);
  await t.fixture.start();
  const raise = await t.fixture.inbox("bad", "raise");
  await t.fixture.inbox("a", "question"); // keeps the run running so it can be paused
  expect(await t.fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  expect((await t.fixture.view()).inbox.find((i) => i.id === raise.id)?.resolved).toBe(false);
  const edited = { ...t.graphJson(), nodes: t.graphJson().nodes.filter((n) => n.id !== "bad") };
  writeFileSync(join(t.fixture.repo, ".graph", graph.name, "graph.json"), JSON.stringify(edited, null, 2) + "\n");
  await t.fixture.start();
  const run = await until("bad's raise resolved after restart", async () => {
    const v = await t.fixture.view();
    return v.inbox.find((i) => i.id === raise.id)?.resolved && !v.nodes.bad ? v : undefined;
  });
  expect(run.inbox.filter((i) => i.node === "bad" && !i.resolved)).toEqual([]);
  expect(Object.keys(run.nodes)).not.toContain("bad");
});

it("startup reconcile resolves the inbox items of a node removed from graph.json while the server was down", { timeout: 30_000 }, async () => {
  const graph = graphOf([broken(), agent("a", "ASK keep going"), fine()]);
  const t = await setup(graph);
  await t.fixture.start();
  const raise = await t.fixture.inbox("bad", "raise");
  await t.fixture.inbox("a", "question"); // keeps the run running so it can be paused
  expect(await t.fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  const edited = { ...t.graphJson(), nodes: t.graphJson().nodes.filter((n) => n.id !== "bad") };
  writeFileSync(join(t.fixture.repo, ".graph", graph.name, "graph.json"), JSON.stringify(edited, null, 2) + "\n");
  await t.fixture.close();
  await t.fixture.open();
  const run = await until("bad's raise resolved after reconcile", async () => {
    const v = await t.fixture.view();
    return v.inbox.find((i) => i.id === raise.id)?.resolved && !v.nodes.bad ? v : undefined;
  });
  expect(run.inbox.filter((i) => i.node === "bad" && !i.resolved)).toEqual([]);
  expect(Object.keys(run.nodes)).not.toContain("bad");
});

it("edit_graph validates like propose_graph and refuses a graph with no applied graph.json", async () => {
  const graph = graphOf([fine()]);
  const t = await setup(graph);
  const edit = createEditGraphHandler(t.fixture.repo);
  const bad = await edit(graph.name, { ...graph, nodes: [{ ...fine(), id: "Bad Id" }] });
  expect(bad.ok).toBe(false);
  expect(bad.text).toContain("call edit_graph again");
  expect(t.graphJson().nodes.map((n) => n.id)).toEqual(["ok"]);
  expect(await edit("nope", graph)).toMatchObject({ ok: false, text: expect.stringContaining("propose_graph") });
  expect((await edit(graph.name, { ...graph, goal: undefined })).ok).toBe(false);
  const good = await edit(graph.name, { ...graph, nodes: [fine(), agent("z", "SUBMIT", ["z.txt"], { input: { files: ["ok.txt"] } })], edges: [edge("ok", "z")] });
  expect(good).toMatchObject({ ok: true });
  expect(good.graph?.version).toBe(2); // exactly one bump from the on-disk v1, despite checkCandidate's forcing
  expect(t.graphJson().version).toBe(2);
});

it("propose_graph accepts services through the tool schema", async () => {
  const graph = graphOf([fine()]);
  let seen: unknown;
  const t = await setup(graph, async (_id, g) => { seen = g; return { ok: true, text: "proposal shown" }; });
  const services = [{ kind: "redis" }];
  t.plan("propose_graph", { graph: { ...graph, services } });
  await t.fixture.engine.sendMessage(t.architectId, "propose a cache");
  const result = await t.tool("propose_graph");
  expect(result.status).toBe("done");
  expect(seen).toMatchObject({ services });
});

it("records pause, resume and notify_user in the action log; a refused action is not logged", async () => {
  const t = await setup(graphOf([agent("a", "ASK keep going")]));
  await t.fixture.start();
  await t.fixture.inbox("a", "question");
  let calls = 0;
  const call = async (name: string, args: unknown) => {
    t.plan(name, args);
    calls++;
    await t.fixture.engine.sendMessage(t.architectId, `do ${name}`);
    await until(`turn ${calls} answered`, async () => (await t.fixture.engine.items(t.architectId)).items.filter((i) => i.kind === "ai" && i.text === "Handled.").length >= calls);
    return t.tool(name);
  };
  // a question is open: steering is refused, nothing is logged
  expect((await call("message_node", { node: "a", text: "hello" })).status).toBe("error");
  expect((await t.fixture.view()).actions ?? []).toEqual([]);
  expect((await call("notify_user", { message: "Please decide about a.\nIt keeps asking.", node: "a", reasoning: "needs a human" })).status).toBe("done");
  // the notice is a needs-you inbox item on the node (it resolves when the node runs again)
  expect((await t.fixture.view()).inbox.find((i) => i.reason === "architect-notice")).toMatchObject({
    kind: "raise", node: "a", to: "user", resolved: false, text: "Please decide about a.\nIt keeps asking.",
  });
  expect((await call("pause_run", { reasoning: "look at it" })).status).toBe("done");
  expect((await call("resume_run", {})).status).toBe("done");
  const run = await t.fixture.view();
  expect(run.actions!.map((a) => [a.tool, a.title])).toEqual([
    ["notify_user", "Notified you: Please decide about a."], ["pause_run", "Paused the run"], ["resume_run", "Resumed the run"],
  ]);
  expect(run.actions![0]).toMatchObject({ reasoning: "needs a human", details: "Please decide about a.\nIt keeps asking." });
  expect(run.actions![1]).toMatchObject({ reasoning: "look at it" });
});

it("resume_run refuses a finished run instead of reopening it without clearing finishedAt/previousStatus", async () => {
  const t = await setup(graphOf([fine()]));
  await t.fixture.start();
  expect((await t.fixture.done()).status).toBe("done");
  expect((await t.fixture.engine.run.finishGraph(t.fixture.graph.name, true)).ok).toBe(true);
  t.plan("resume_run", { reasoning: "keep going" });
  await t.fixture.engine.sendMessage(t.architectId, "resume the run");
  const result = await t.tool("resume_run");
  expect(result.status).toBe("error");
  expect(result.result).toContain("finished");
  const view = await t.fixture.view();
  expect(view.status).toBe("finished");
  expect(view.finishedAt).toBeTruthy();
});

it("compacts the Architect conversation and never throws", async () => {
  const t = await setup(graphOf([fine()]));
  await t.fixture.engine.sendMessage(t.architectId, "Build the thing, keep it small");
  await until("the Architect answered", async () => (await t.fixture.engine.items(t.architectId)).items.some((i) => i.kind === "ai"));
  expect(typeof (await t.fixture.engine.compactArchitect(t.architectId)).ok).toBe("boolean");
  expect(await t.fixture.engine.compactArchitect(99_999)).toMatchObject({ ok: false });
});

it("starting a run compacts the Architect conversation once, not a resume", async () => {
  const t = await setup(graphOf([agent("a", "ASK keep going")]));
  await writeArchitect(t.fixture.repo, "delivery", { conversationId: t.architectId, goal: "Delivery tests", model: "faux/faux" });
  const compact = vi.spyOn(t.fixture.engine, "compactArchitect");
  await t.fixture.start();
  await until("compaction requested", () => compact.mock.calls.length > 0);
  expect(compact).toHaveBeenCalledWith(t.architectId);
  await t.fixture.inbox("a", "question");
  expect(await t.fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  await t.fixture.start(); // resume: the nodes already have conversations
  await new Promise((r) => setTimeout(r, 100));
  expect(compact).toHaveBeenCalledTimes(1);
});
