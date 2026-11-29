// Join (merge-all, pick-one, resolver) and Milestone commits against a real temporary git repo.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 90_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

/**
 * Test-only deterministic faux model. `DIRECTIVE: <plan>` in the node prompt is a `;`-separated action list:
 *   WRITE <path>|<content>, BASH <command>, ASK <question>, ASKOPT <question>|<a,b>,
 *   PICK <branch>|<reason>, COMMIT <msg>|<a,b>, SUBMIT
 * The model replays from the durable transcript; the action index is the number of tool results so far.
 */
function joinModels() {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const textOf = (content: unknown): string =>
    typeof content === "string" ? content : Array.isArray(content)
      ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const declaredOutputs = (first: string): string[] =>
    (/^# Your output contract([\s\S]*?)(?=\n\n|$)/m.exec(first)?.[1] ?? "").split("\n")
      .map((s) => s.trim().replace(/^- /, "")).filter((s) => s && !s.startsWith("Plus a written"));
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const first = textOf(msgs.find((m) => m.role === "user")?.content);
    const outputs = declaredOutputs(first);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    if (!action) return fauxAssistantMessage("node finished.");
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("BASH ")) return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
    if (action.startsWith("ASKOPT ")) {
      const rest = action.slice(7), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("ask_user", { question: rest.slice(0, i).trim(), options: rest.slice(i + 1).split(",").map((s) => s.trim()) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("ASK ")) return fauxAssistantMessage(fauxToolCall("ask_user", { question: action.slice(4) }), { stopReason: "toolUse" });
    if (action.startsWith("PICK ")) {
      const rest = action.slice(5), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("pick_branch", { branch: rest.slice(0, i).trim(), reason: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("COMMIT ")) {
      const rest = action.slice(7), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("commit", { message: rest.slice(0, i).trim(), files: rest.slice(i + 1).split(",").map((s) => s.trim()) }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: outputs, summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id } };
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-join-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  delete process.env.GV_TEST_CRASH_AT;
  delete process.env.GV_TEST_CRASH_NODE;
  await engine?.close().catch(() => {});
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

function agent(id: string, directive: string, outputs: string[] = [], inputs: string[] = []): GraphNode {
  return { id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files: outputs, summary: true } };
}
function joinNode(directive: string, opts: GraphNode["join"], outputs: string[] = [], check?: string): GraphNode {
  return {
    id: "join", title: "Join", kind: "join", join: opts, prompt: `DIRECTIVE: ${directive}`,
    input: { files: [] }, output: { files: outputs, summary: true, ...(check ? { check } : {}) },
  };
}
function milestone(id: string, directive: string, approve = false): GraphNode {
  return {
    id, title: id, kind: "milestone", milestone: { approve }, prompt: `DIRECTIVE: ${directive}`,
    input: { files: [] }, output: { files: [], summary: true },
  };
}

async function setup(graph: Graph) {
  const { models, model } = joinModels();
  dir = mkdtempSync(join(tmpdir(), "graphview-join-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  const gitCmd = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid",
    GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid",
  } });
  gitCmd("init", "-q");
  gitCmd("config", "user.name", "Example");
  gitCmd("config", "user.email", "example@example.invalid");
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  gitCmd("add", "seed.txt");
  gitCmd("commit", "-q", "-m", "initial");
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}
const json = async (path: string, init?: RequestInit) => {
  const res = await app!.request(path, init);
  return { status: res.status, body: await res.json() as any };
};
const post = (path: string, body?: unknown) => json(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await json(`/api/graphs/${name}`)).body.live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const worktreeCount = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
const worktreeDir = (source: string, root: string) => join(dataDir, "worktrees", "g", source, root);
const restart = async () => {
  await engine!.close();
  const { models, model } = joinModels();
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
};

function forkGraph(roots: GraphNode[], join: GraphNode, source = "up"): Graph {
  return {
    name: "g", goal: "join test", version: 1, parallelCap: 6,
    nodes: [agent(source, "WRITE base.txt|base; SUBMIT", ["base.txt"]), ...roots, join],
    edges: [
      ...roots.map((n) => ({ from: source, to: n.id, label: "base", fork: true })),
      ...roots.map((n) => ({ from: n.id, to: join.id, label: n.id })),
    ],
  };
}

describe("join and milestone nodes", () => {
  it("merge-all of two clean branches finishes with no conversation and removes the worktrees", async () => {
    await setup(forkGraph([
      agent("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
      agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
    ], joinNode("", { mode: "merge-all" })));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    expect(v.nodes.join.conversationId).toBeNull(); // no LLM call for a clean merge
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    expect(v.nodes.join.summary).toContain("left.txt, right.txt");
    expect(readFileSync(join(dir, "left.txt"), "utf8")).toBe("L");
    expect(readFileSync(join(dir, "right.txt"), "utf8")).toBe("R");
    expect(existsSync(worktreeDir("up", "left"))).toBe(false);
    expect(worktreeCount()).toBe(1);
    expect(git("status", "--porcelain").split("\n").filter(Boolean).sort()).toEqual(["?? .graph/", "?? base.txt", "?? left.txt", "?? right.txt"]);
  }, 120_000);

  it("conflicting branches start the resolver, which resolves and passes the check", async () => {
    const check = "test \"$(cat shared.txt)\" = resolved";
    await setup(forkGraph([
      agent("left", "WRITE shared.txt|left; SUBMIT", ["shared.txt"]),
      agent("right", "WRITE shared.txt|right; SUBMIT", ["shared.txt"]),
    ], joinNode("WRITE shared.txt|resolved; SUBMIT", { mode: "merge-all" }, ["shared.txt"], check)));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    expect(v.nodes.join.conflicts).toEqual(["shared.txt"]);
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    expect(v.nodes.join.conversationId).not.toBeNull();
    expect(readFileSync(join(dir, "shared.txt"), "utf8")).toBe("resolved");
    expect(worktreeCount()).toBe(1);
  }, 120_000);

  it("pick-one by agent merges only the picked branch", async () => {
    await setup(forkGraph([
      agent("left", "WRITE choice.txt|left; SUBMIT", ["choice.txt"]),
      agent("right", "WRITE choice.txt|right; SUBMIT", ["choice.txt"]),
    ], joinNode("PICK right|right is better; SUBMIT", { mode: "pick-one", pickBy: "agent", criteria: "prefer right" }, ["choice.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    expect(v.nodes.join.picked).toBe("right");
    expect(v.nodes.join.mergedBranches).toEqual(["right"]);
    expect(readFileSync(join(dir, "choice.txt"), "utf8")).toBe("right");
    expect(v.nodes.join.conversationId).not.toBeNull();
  }, 120_000);

  it("pick-one by user asks a question with branch options and merges the answered branch", async () => {
    await setup(forkGraph([
      agent("left", "WRITE choice.txt|left; SUBMIT", ["choice.txt"]),
      agent("right", "WRITE choice.txt|right; SUBMIT", ["choice.txt"]),
    ], joinNode("ASKOPT Which branch?|left,right; PICK left|user chose left; SUBMIT", { mode: "pick-one", pickBy: "user" }, ["choice.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("pick question", async () => (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    expect(item.text).toContain("Which branch?");
    expect(await engine!.run.answerQuestion("g", "join", item.taskId!, "left")).toBe(true);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.picked).toBe("left");
    expect(v.nodes.join.mergedBranches).toEqual(["left"]);
    expect(readFileSync(join(dir, "choice.txt"), "utf8")).toBe("left");
  }, 120_000);

  it("user pick exposes exact branch options and merges only the answered branch", async () => {
    await setup(forkGraph([
      agent("left", "WRITE choice.txt|left; SUBMIT", ["choice.txt"]),
      agent("right", "WRITE choice.txt|right; SUBMIT", ["choice.txt"]),
    ], joinNode("ASKOPT Which branch?|left,right; PICK right|user chose right; SUBMIT", { mode: "pick-one", pickBy: "user" }, ["choice.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("pick question", async () => (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    expect(item.kind).toBe("question");
    expect(item.node).toBe("join");
    expect((item as any).options).toEqual(["left", "right"]); // exactly the branch root ids
    expect((await view("g"))!.nodes.join.status).toBe("running");
    expect(await engine!.run.answerQuestion("g", "join", item.taskId!, "right")).toBe(true);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.picked).toBe("right");
    expect(v.nodes.join.mergedBranches).toEqual(["right"]);
    expect(readFileSync(join(dir, "choice.txt"), "utf8")).toBe("right");
    expect(worktreeCount()).toBe(1);
    expect(existsSync(worktreeDir("up", "left"))).toBe(false);
    expect(existsSync(worktreeDir("up", "right"))).toBe(false);
  }, 120_000);

  it("an answer that is not a branch id is rejected, leaving the question pending", async () => {
    await setup(forkGraph([
      agent("left", "WRITE choice.txt|left; SUBMIT", ["choice.txt"]),
      agent("right", "WRITE choice.txt|right; SUBMIT", ["choice.txt"]),
    ], joinNode("ASKOPT Choose|left,right; PICK left|left chosen; SUBMIT", { mode: "pick-one", pickBy: "user" }, ["choice.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("pick question", async () => (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    expect(await engine!.run.answerQuestion("g", "join", item.taskId!, "nonsense")).toBe(false);
    const still = (await view("g"))!.inbox.find((i) => i.id === item.id);
    expect(still?.resolved).toBe(false); // re-askable, not a silent wrong merge
    expect(await engine!.run.answerQuestion("g", "join", item.taskId!, "left")).toBe(true);
    const v = await waitDone("g");
    expect(v.nodes.join.picked).toBe("left");
    expect(v.nodes.join.mergedBranches).toEqual(["left"]);
    expect(readFileSync(join(dir, "choice.txt"), "utf8")).toBe("left");
  }, 120_000);

  it("an unknown pick_branch id is rejected and a valid pick still merges once", async () => {
    await setup(forkGraph([
      agent("left", "WRITE left.txt|left; SUBMIT", ["left.txt"]),
      agent("right", "WRITE right.txt|right; SUBMIT", ["right.txt"]),
    ], joinNode("PICK bogus|bad id; PICK right|valid; SUBMIT", { mode: "pick-one", pickBy: "agent", criteria: "prefer right" }, ["right.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.picked).toBe("right");
    expect(v.nodes.join.mergedBranches).toEqual(["right"]);
    expect(existsSync(join(dir, "left.txt"))).toBe(false);
    expect(readFileSync(join(dir, "right.txt"), "utf8")).toBe("right");
  }, 120_000);

  it("calling pick_branch twice does not merge twice", async () => {
    await setup(forkGraph([
      agent("left", "WRITE choice.txt|left; SUBMIT", ["choice.txt"]),
      agent("right", "WRITE choice.txt|right; SUBMIT", ["choice.txt"]),
    ], joinNode("PICK left|first; PICK left|second; SUBMIT", { mode: "pick-one", pickBy: "agent", criteria: "prefer left" }, ["choice.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.picked).toBe("left");
    expect(v.nodes.join.mergedBranches).toEqual(["left"]);
    expect(readFileSync(join(dir, "choice.txt"), "utf8")).toBe("left");
    expect(worktreeCount()).toBe(1);
  }, 120_000);

  it("a restart while the user question is pending keeps it and merges exactly once", async () => {
    await setup(forkGraph([
      agent("left", "WRITE choice.txt|left; SUBMIT", ["choice.txt"]),
      agent("right", "WRITE choice.txt|right; SUBMIT", ["choice.txt"]),
    ], joinNode("ASKOPT Pick one|left,right; PICK left|left chosen; SUBMIT", { mode: "pick-one", pickBy: "user" }, ["choice.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("pick question", async () => (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    await restart();
    const parked = await until("question survives restart", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    expect((parked as any).options).toEqual(["left", "right"]);
    expect((await view("g"))!.nodes.join.mergedBranches).toBeUndefined();
    expect(await engine!.run.answerQuestion("g", "join", parked.taskId!, "left")).toBe(true);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.picked).toBe("left");
    expect(v.nodes.join.mergedBranches).toEqual(["left"]);
    expect(readFileSync(join(dir, "choice.txt"), "utf8")).toBe("left");
    expect(worktreeCount()).toBe(1);
  }, 120_000);

  it("a restart mid-join does not merge a branch twice", async () => {
    await setup(forkGraph([
      agent("left", "WRITE conflict.txt|left; SUBMIT", ["conflict.txt"]),
      agent("right", "WRITE conflict.txt|right; SUBMIT", ["conflict.txt"]),
    ], joinNode("ASK need guidance?; WRITE conflict.txt|resolved; SUBMIT", { mode: "merge-all" }, ["conflict.txt"])));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("resolver question", async () => (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    const before = (await view("g"))!.nodes.join;
    expect(before.mergedBranches).toEqual(["left", "right"]);
    // A sentinel in main survives the restart; a second merge would overwrite it with conflict markers.
    writeFileSync(join(dir, "conflict.txt"), "sentinel\n");
    await restart();
    const parked = await until("question after restart", async () => (await view("g"))?.inbox.find((i) => i.node === "join" && i.kind === "question" && !i.resolved));
    expect(await engine!.run.answerQuestion("g", "join", parked.taskId!, "yes")).toBe(true);
    const v = await waitDone("g");
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    // The resolver continues from the durable doc: its WRITE is the next replayed action after the parked ASK.
    expect(v.nodes.join.status).toBe("done");
    expect(readFileSync(join(dir, "conflict.txt"), "utf8")).toBe("resolved");
  }, 120_000);

  it("a milestone commits only graph-produced files, rejects others, and waits for approval", async () => {
    await setup(forkGraph([
      agent("left", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("right", "WRITE b.txt|B; SUBMIT", ["b.txt"]),
    ], joinNode("", { mode: "merge-all" }, ["a.txt", "b.txt"])));
    // Add the milestone after its parents are known (validation was already done by the graph helper).
    const g = JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8")) as Graph;
    g.nodes.push(milestone("commit", "COMMIT bad message|unrelated.txt; COMMIT feat: add files|a.txt,b.txt; SUBMIT", true));
    g.edges.push({ from: "join", to: "commit", label: "merged" });
    writeFileSync(join(dir, ".graph/g/graph.json"), JSON.stringify(g, null, 2));
    writeFileSync(join(dir, "unrelated.txt"), "do not commit\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const held = await until("held milestone commit", async () => (await view("g"))?.inbox.find((i) => i.node === "commit" && i.kind === "held" && !i.resolved));
    expect(held.reason).toBe("milestone commit");
    expect(held.text).toContain("feat: add files");
    expect(held.text).toContain("a.txt");
    expect(git("log", "-1", "--format=%s")).toBe("initial");
    expect(await engine!.run.decideHeld("g", "commit", held.taskId!, true)).toBe(true);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.commit.status).toBe("done");
    expect(v.nodes.commit.commits).toHaveLength(1);
    expect(git("log", "-1", "--format=%s")).toBe("feat: add files");
    expect(git("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort()).toEqual(["a.txt", "b.txt"]);
    expect(git("status", "--porcelain")).toContain("?? unrelated.txt"); // never committed
  }, 120_000);

  it("a replayed commit call records the same sha without a second commit", async () => {
    await setup(forkGraph([
      agent("left", "WRITE only.txt|only; SUBMIT", ["only.txt"]),
      agent("right", "SUBMIT", []),
    ], joinNode("", { mode: "merge-all" })));
    const g = JSON.parse(readFileSync(join(dir, ".graph/g/graph.json"), "utf8")) as Graph;
    g.nodes.push(milestone("commit", "COMMIT feat: one|a.txt,only.txt; COMMIT again: two|a.txt,only.txt; SUBMIT"));
    g.edges.push({ from: "join", to: "commit", label: "merged" });
    // a.txt is graph-produced by a command in main? Give the milestone a declared upstream output instead:
    // A replay of the same commit call (after a restart) must not create a second commit.
    g.nodes[g.nodes.findIndex((n) => n.id === "commit")].prompt =
      "DIRECTIVE: COMMIT feat: one|only.txt; COMMIT feat: one|only.txt; SUBMIT";
    writeFileSync(join(dir, ".graph/g/graph.json"), JSON.stringify(g, null, 2));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.commit.status).toBe("done");
    expect(v.nodes.commit.commits).toHaveLength(1);
    expect(git("log", "--oneline").split("\n").length).toBe(2); // initial + exactly one milestone commit
  }, 120_000);
});
