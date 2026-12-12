import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { diffSnapshots, type GraphSnapshot } from "../../client/notifications.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { createEngine, type Engine } from "./engine.ts";
import { setRunSettings } from "./settings.ts";

// A whole engine run (start, model passes, loop re-prompt, compaction, publish) can take far
// longer than a few seconds on a loaded CI runner, so every wait shares one generous budget.
const RUN_WAIT = { timeout: 30_000 } as const;
// RUN_WAIT is useless if the test itself is killed first: raise this file's timeout above it
// (Vitest's default is 5s).
vi.setConfig({ testTimeout: 60_000 });

let engine: Engine | undefined;
const tempDirs: string[] = [];
afterEach(async () => {
  await engine?.close();
  engine = undefined;
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { force: true, recursive: true });
});

const agent = (id: string, check?: string): GraphNode => ({
  id, title: id, prompt: `Role: ${id}`, isolation: "host", input: { files: [] },
  output: { files: [`${id}.txt`], summary: true, ...(check ? { check } : {}) },
});

const loop: Graph = {
  name: "iteration", goal: "build and review", version: 1,
  nodes: [agent("build"), agent("review"), {
    id: "gate", title: "Gate", prompt: "Role: gate", kind: "condition", input: { files: ["review.txt"] },
    output: { files: [], summary: true }, condition: { routes: [
      { name: "again", description: "revise the build" }, { name: "pass", description: "finish" },
    ] },
  }, agent("publish")],
  edges: [{ label: "", from: "build", to: "review" }, { label: "", from: "review", to: "gate" },
    { label: "", from: "gate", to: "build", route: "again" }, { label: "", from: "gate", to: "publish", route: "pass" }],
};

const content = (m: Message | undefined) => typeof m?.content === "string" ? m.content :
  (m?.content ?? []).map((part) => part.type === "text" ? part.text : "").join("");
const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) => fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });

async function setup(graph: Graph, respond: FauxResponseFactory, git = false) {
  const projectDir = mkdtempSync(join(tmpdir(), "gv-loop-project-"));
  const dataDir = mkdtempSync(join(tmpdir(), "gv-loop-data-"));
  tempDirs.push(projectDir, dataDir);
  vi.stubEnv("GRAPHVIEW_DATA_DIR", dataDir);
  if (git) vi.stubEnv("GV_TEST_HOST_ISOLATION", "0");
  const models = createModels();
  const faux = fauxProvider({ provider: "loop-test", models: [{ id: "default" }, { id: "router" }] });
  models.setProvider(faux.provider);
  faux.appendResponses(Array.from({ length: 200 }, () => respond));
  const m = faux.getModel();
  const model = { provider: m.provider, modelId: m.id };
  const dir = join(projectDir, ".graph", graph.name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${m.provider}/${m.id}` }));
  if (git) {
    const run = (...args: string[]) => execFileSync("git", args, { cwd: projectDir });
    run("init", "-q"); run("config", "user.name", "Loops test"); run("config", "user.email", "test@example.invalid");
    run("add", "-A"); run("commit", "-qm", "initial");
  }
  const open = () => createEngine({ projectDir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  engine = await open();
  const app = createApp({ projectDir, engine, defaultModel: model });
  return { projectDir, app, get run() { return engine!.run; }, view: () => engine!.run.runView(graph.name),
    restart: async () => { await engine!.close(); engine = await open(); },
  };
}

function runModel(events: string[], forceLoop: boolean | (() => boolean) = false) {
  return ({ messages }: { messages: Message[] }) => {
    const system = messages.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system) : "";
    if (sys.includes("context summarization assistant")) {
      events.push("compact");
      return fauxAssistantMessage("Previous work summarized.");
    }
    const id = /Role: (\w+)/.exec(sys)?.[1] ?? "";
    const user = messages.findLastIndex((m) => m.role === "user");
    const prompt = content(messages[user]);
    const second = prompt.includes("# Loop feedback");
    const tail = messages.slice(user + 1).filter((m) => m.role === "toolResult");
    if (!tail.length) events.push(`${id}:${second ? "loop" : "first"}`);
    if (id === "gate") {
      if (!tail.length) {
        expect(prompt).toContain(`summary: review ${second ? "updated" : "initial"}`);
        return call("read", { path: "review.txt" });
      }
      if (tail.length === 1) {
        expect(content(tail[0])).toContain(second ? "updated" : "initial");
        const force = typeof forceLoop === "function" ? forceLoop() : forceLoop;
        return call("submit_route", { route: second && !force ? "pass" : "again", reason: second && !force ? "Ready" : "Please revise the build" });
      }
    } else if (!tail.length) {
      const version = second ? "updated" : "initial";
      if (second) {
        expect(prompt).toContain("Please revise the build");
        expect(prompt).toContain(`Your previous outputs: ${id}.txt`);
        if (id === "review") expect(prompt).toContain("summary: build updated");
      }
      return call("write", { path: `${id}.txt`, content: version });
    } else if (tail.length === 1) {
      // A large first summary guarantees that pi-durable elects to compact the build transcript.
      const summary = id === "build" && !second ? "build initial " + "word ".repeat(22_000) : `${id} ${second ? "updated" : "initial"}`;
      return call("submit_output", { files: [`${id}.txt`], summary });
    }
    return fauxAssistantMessage("Done.");
  };
}

it("loops in a real lane, compacts before re-prompting, and takes the forward route on pass two", async () => {
  const events: string[] = [];
  const { run, view } = await setup(loop, runModel(events), true);
  expect((await run.startRun(loop.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ status: "done" }), RUN_WAIT);
  const v = (await view())!;
  expect(v.nodes.gate).toMatchObject({ status: "done", route: "pass", routeReason: "Ready", loopPasses: { build: 1 } });
  expect(v.nodes.build.lane).toBe(v.nodes.gate.lane);
  expect(readFileSync(join(v.nodes.build.workspaceDir!, "build.txt"), "utf8")).toBe("updated");
  expect(v.nodes.publish.status).toBe("done");
  expect(events.indexOf("compact")).toBeGreaterThan(events.indexOf("gate:first"));
  expect(events.indexOf("build:loop")).toBeGreaterThan(events.indexOf("compact"));
});

it("waits out a slow model pass instead of timing out after three seconds", async () => {
  const graph: Graph = { ...loop, name: "slow", nodes: [agent("build"), agent("review")], edges: [
    { label: "", from: "build", to: "review" },
  ] };
  let releaseSlow: (() => void) | undefined;
  const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
  const { run, view } = await setup(graph, async ({ messages }) => {
    const sys = getSystemMessageText(messages.find((m) => m.role === "system")! as any);
    const id = /Role: (\w+)/.exec(sys)?.[1] ?? "";
    const user = messages.findLastIndex((m) => m.role === "user");
    const tail = messages.slice(user + 1).filter((m) => m.role === "toolResult");
    // Hold review's first pass until the wait below has started, then take longer than 3s.
    if (id === "review" && !tail.length) {
      await slowGate;
      await new Promise((resolve) => setTimeout(resolve, 3_200));
    }
    if (!tail.length) return call("write", { path: `${id}.txt`, content: "ok" });
    if (tail.length === 1) return call("submit_output", { files: [`${id}.txt`], summary: id });
    return fauxAssistantMessage("Done.");
  });
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: { build: { status: "done" } } }), RUN_WAIT);
  releaseSlow!();
  await vi.waitFor(async () => expect(await view()).toMatchObject({ status: "done" }), RUN_WAIT);
});

it("takes a forward edge that shares a looping route instead of dropping it", async () => {
  const events: string[] = [];
  setRunSettings({ loopBudget: 2, parallelCap: 2 });
  // gate -again-> build is a back edge; gate -again-> publish is a forward edge on the same route.
  const graph: Graph = { ...loop, name: "fanout", edges: [
    { label: "", from: "build", to: "review" }, { label: "", from: "review", to: "gate" },
    { label: "", from: "gate", to: "build", route: "again" }, { label: "", from: "gate", to: "publish", route: "again" },
  ] };
  const { run, view } = await setup(graph, runModel(events, true));
  expect((await run.startRun(graph.name)).ok).toBe(true);
  // The loop keeps going to the budget, but the forward branch must have run from the first pass.
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 2 } }, publish: { status: "done" },
  } }), RUN_WAIT);
});

it("resets a deferred loop when a graph edit removes its forward target", async () => {
  const events: string[] = [];
  setRunSettings({ loopBudget: 2, parallelCap: 2 });
  // park holds a slot on a question, so publish (blocked by park) stays waiting while gate is deferred.
  const graph: Graph = { ...loop, name: "edited", nodes: [...loop.nodes, agent("park")], edges: [
    { label: "", from: "build", to: "review" }, { label: "", from: "review", to: "gate" },
    { label: "", from: "gate", to: "build", route: "again" }, { label: "", from: "gate", to: "publish", route: "again" },
    { label: "", from: "park", to: "publish" },
  ] };
  const base = runModel(events, true);
  const fixture = await setup(graph, ({ messages }) => {
    const sys = getSystemMessageText(messages.find((m) => m.role === "system")! as any);
    if (/Role: park/.test(sys)) return call("ask_user", { question: "hold" });
    return base({ messages });
  }, false);
  const { run, view, projectDir } = fixture;
  expect((await run.startRun(graph.name)).ok).toBe(true);
  // Deferred: gate is done with its route live, publish cannot start (park is still asking).
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "done", route: "again", loopPasses: { build: 1 } }, publish: { status: "waiting" },
  } }), RUN_WAIT);
  // A graph edit drops the forward target mid-run: the deferred reset must still complete.
  const saved = JSON.parse(readFileSync(join(projectDir, ".graph", graph.name, "graph.json"), "utf8"));
  writeFileSync(join(projectDir, ".graph", graph.name, "graph.json"), JSON.stringify({
    ...saved,
    nodes: saved.nodes.filter((n: GraphNode) => n.id !== "publish"),
    edges: saved.edges.filter((e: { from: string; to: string }) => e.from !== "publish" && e.to !== "publish"),
  }));
  await run.syncGraph(graph.name);
  // Gate leaves done and loops to the budget instead of staying done with a pending reset forever.
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 2 } },
  } }), RUN_WAIT);
  expect((await view())!.nodes.publish).toBeUndefined();
  expect((await view())!.inbox.filter((i) => !i.resolved && i.kind === "raise")).toMatchObject([{ reason: "loop-exhausted", node: "gate" }]);
});

it("does not fire the node_done hook for a deferred loop reset", async () => {
  const events: string[] = [];
  setRunSettings({ loopBudget: 2, parallelCap: 2 });
  const graph: Graph = { ...loop, name: "hooked", edges: [
    { label: "", from: "build", to: "review" }, { label: "", from: "review", to: "gate" },
    { label: "", from: "gate", to: "build", route: "again" }, { label: "", from: "gate", to: "publish", route: "again" },
  ] };
  const { run, view, projectDir } = await setup(graph, runModel(events, true));
  writeFileSync(join(projectDir, ".graph", "hooks.json"),
    JSON.stringify({ events: { node_done: [{ command: "cat >> node-done.log; echo >> node-done.log" }] } }));
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 2 } }, publish: { status: "done" },
  } }), RUN_WAIT);
  const payloads = readFileSync(join(projectDir, "node-done.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  // The deferred markDone is not a terminal completion: no node_done for gate, while real ones still fire.
  expect(payloads.filter((p) => p.node === "gate")).toEqual([]);
  expect(payloads.filter((p) => p.node === "build").length).toBeGreaterThan(0);
});

it("holds at loopBudget (ignoring raiseAfter) and raises again on the next pass after Retry", async () => {
  const events: string[] = [];
  // raiseAfter: 1 must not hold at pass 1; loopBudget: 2 holds at pass 2 and again at pass 3 after Retry.
  setRunSettings({ raiseAfter: 1, loopBudget: 2, parallelCap: 1 });
  const graph = { ...loop, nodes: [...loop.nodes, agent("independent")] };
  let gateRoutes = 0;
  const fixture = await setup(graph, runModel(events, () => ++gateRoutes <= 3));
  const { view } = fixture;
  expect((await fixture.run.startRun(graph.name)).ok).toBe(true);
  // Reaching pass 2 held proves pass 1 did not hold despite raiseAfter: 1.
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 2 } }, build: { status: "done" },
    review: { status: "done" }, independent: { status: "done" }, publish: { status: "waiting" },
  } }), RUN_WAIT);
  expect((await view())!.inbox.filter((i) => !i.resolved)).toMatchObject([{ kind: "raise", reason: "loop-exhausted", node: "gate" }]);
  expect(events.indexOf("independent:first")).toBeGreaterThan(events.indexOf("gate:first"));
  await fixture.restart();
  expect((await view())?.nodes.gate.loopPasses).toEqual({ build: 2 });
  expect((await fixture.run.retryNode(graph.name, "gate")).ok).toBe(true);
  // Pass 3 (gate route 3) loops again, so it must raise again rather than run uncapped past the budget.
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 3 } }, publish: { status: "waiting" },
  } }), RUN_WAIT);
  expect((await view())!.inbox.filter((i) => i.reason === "loop-exhausted" && !i.resolved)).toHaveLength(1);
  expect((await fixture.run.retryNode(graph.name, "gate")).ok).toBe(true);
  // Route 4 passes forward and finishes with the count intact.
  await vi.waitFor(async () => expect(await view()).toMatchObject({ status: "done", nodes: {
    gate: { status: "done", route: "pass", loopPasses: { build: 3 } }, publish: { status: "done" },
  } }), RUN_WAIT);
});

it("raises on the next pass after loopBudget is lowered mid-run below the existing count", async () => {
  const events: string[] = [];
  setRunSettings({ loopBudget: 10, parallelCap: 1 });
  let gateRoutes = 0;
  // On the second gate decision (pass 1 already counted), drop the budget to 1 before it loops again:
  // the next pass increments to 2, past the lowered budget, and must raise.
  const fixture = await setup(loop, runModel(events, () => {
    if (++gateRoutes === 2) setRunSettings({ loopBudget: 1, parallelCap: 1 });
    return true;
  }));
  const { view } = fixture;
  expect((await fixture.run.startRun(loop.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 2 } }, publish: { status: "waiting" },
  } }), RUN_WAIT);
  expect((await view())!.inbox.filter((i) => !i.resolved)).toMatchObject([{ kind: "raise", reason: "loop-exhausted", node: "gate" }]);
});

it("runFromNode clears loop raise counters and handoff state so the re-run starts with a fresh budget", async () => {
  const events: string[] = [];
  setRunSettings({ loopBudget: 2, parallelCap: 1 });
  const fixture = await setup(loop, runModel(events, true));
  const { view } = fixture;
  expect((await fixture.run.startRun(loop.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    gate: { status: "held", loopPasses: { build: 2 } },
  } }), RUN_WAIT);
  const ran = await fixture.run.runFromNode(loop.name, "build");
  expect(ran).toMatchObject({ ok: true, reset: ["build", "review", "gate", "publish"] });
  // runFromNode resolves the old raise; the next one must come after two more passes, not one.
  await vi.waitFor(async () => expect((await view())!.inbox.filter((i) =>
    i.kind === "raise" && i.reason === "loop-exhausted" && !i.resolved)).toHaveLength(1), RUN_WAIT);
  expect((await view())!.nodes.gate.loopPasses).toEqual({ build: 2 });
});

it("uses the condition model override and rejects write and submit_output", async () => {
  const graph = { ...loop,
    nodes: loop.nodes.map((n) => n.kind === "condition" ? { ...n, model: "loop-test/router" } : n),
    edges: loop.edges.filter((e) => e.route !== "again"),
  };
  const normal = runModel([]);
  const { run, view, projectDir } = await setup(graph, ({ messages }, _options, _state, model) => {
    const sys = getSystemMessageText(messages.find((m) => m.role === "system")! as any);
    if (!sys.includes("Role: gate")) return normal({ messages });
    expect(model.id).toBe("router");
    const n = messages.filter((m) => m.role === "toolResult").length;
    if (n === 0) return call("write", { path: "should-not-exist.txt", content: "test" });
    if (n === 1) return call("submit_output", { files: [], summary: "wrong tool" });
    if (n === 2) return call("submit_route", { route: "pass", reason: "read-only decision" });
    return fauxAssistantMessage("Done.");
  });
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: { gate: { status: "done", route: "pass" } } }), RUN_WAIT);
  expect(existsSync(join(projectDir, "should-not-exist.txt"))).toBe(false);
  const items = (await engine!.items((await view())!.nodes.gate.conversationId!)).items;
  for (const name of ["write", "submit_output"]) expect(items).toContainEqual(expect.objectContaining({ kind: "tool", name, status: "error" }));
});

it("re-prompts a failing check within the same attempt and uses live settings to hold it", async () => {
  setRunSettings({ raiseAfter: 5, maxAttempts: 1 });
  const graph = { ...loop, nodes: [agent("build", "echo repair-needed; false"), agent("independent")], edges: [] };
  let continuations = 0;
  const { run, view } = await setup(graph, ({ messages }) => {
    const sys = getSystemMessageText(messages.find((m) => m.role === "system")! as any);
    const id = sys.includes("Role: build") ? "build" : "independent";
    const user = messages.findLastIndex((m) => m.role === "user");
    const tail = messages.slice(user + 1).filter((m) => m.role === "toolResult");
    if (!tail.length && content(messages[user]).includes("The output check failed")) {
      expect(content(messages[user])).toContain("repair-needed");
      continuations++;
      setRunSettings({ raiseAfter: 2, maxAttempts: 1 });
      return call("submit_output", { files: ["build.txt"], summary: "retry check" });
    }
    if (!tail.length) return call("write", { path: `${id}.txt`, content: "ok" });
    if (tail.length === 1 && !content(tail[0]).includes("Stop here")) return call("submit_output", { files: [`${id}.txt`], summary: "first check" });
    return fauxAssistantMessage("Done.");
  });
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ nodes: {
    build: { status: "held", attempt: 1, checkFailures: 2 }, independent: { status: "done" },
  } }), RUN_WAIT);
  expect(continuations).toBe(1);
  expect((await view())!.inbox).toMatchObject([{ kind: "raise", node: "build", reason: "check-failed" }]);
});

it("stops at the live maxAttempts and feeds the desktop notification snapshot", async () => {
  setRunSettings({ maxAttempts: 5 });
  const graph = { ...loop, nodes: [agent("build")], edges: [] };
  let calls = 0;
  const { run, view, app } = await setup(graph, () => {
    if (++calls === 2) setRunSettings({ maxAttempts: 2 });
    return fauxAssistantMessage("I did not submit.");
  });
  expect((await run.startRun(graph.name)).ok).toBe(true);
  await vi.waitFor(async () => expect(await view()).toMatchObject({ status: "attention", nodes: {
    build: { status: "needs-user", attempt: 2, maxAttempts: 2 },
  } }), RUN_WAIT);
  expect(calls).toBe(2);
  expect((await view())!.inbox).toMatchObject([{ kind: "raise", node: "build", reason: "max-attempts", resolved: false }]);
  const [listing] = await (await app.request("/api/graphs")).json() as Omit<GraphSnapshot, "key" | "failed">[];
  const snapshot: GraphSnapshot = { ...listing, key: `p/${graph.name}`, failed: 0 };
  expect(diffSnapshots(new Map([[snapshot.key, { ...snapshot, status: "running", needYou: 1, maxAttemptRaises: [] }]]), [snapshot]))
    .toMatchObject([{ kind: "needs-you" }]);
});
