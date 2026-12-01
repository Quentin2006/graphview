// Milestone-specific run-engine tests: first/continuation messages, approval of several commits, and scope.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSystemMessageText, type Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { approvalText, graphPrFirstMessage, graphPrResumeMessage } from "./milestone.ts";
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

/** Faux model from `DIRECTIVE: a;b;c` in the node prompt; records every submitted user message. */
function milestoneModels(failFirst = 0) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const userMessages: string[] = [];
  const failedMilestone = new Set<string>();
  const textOf = (content: unknown): string => typeof content === "string" ? content : Array.isArray(content)
    ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("") : "";
  const reply = (ctx: { messages: Message[] }) => {
    const msgs = ctx.messages;
    const system = msgs.find((m) => m.role === "system");
    const sys = system ? getSystemMessageText(system as any) : "";
    const firstUser = textOf(msgs.find((m) => m.role === "user")?.content);
    if (failFirst > 0 && firstUser.includes("Milestone commit") && !failedMilestone.has(firstUser)) {
      failedMilestone.add(firstUser);
      return fauxAssistantMessage("", { stopReason: "error", errorMessage: "UND_ERR_SOCKET" });
    }
    const actions = (/DIRECTIVE: (.*)/.exec(sys)?.[1] ?? "").split(";").map((s) => s.trim()).filter(Boolean);
    const user = firstUser;
    // Record a message only the first time the model sees it (durable replay otherwise repeats it).
    if (!userMessages.includes(user)) userMessages.push(user);
    const action = actions[msgs.filter((m) => m.role === "toolResult").length];
    if (!action) return fauxAssistantMessage("idle.");
    if (action.startsWith("WRITE ")) {
      const rest = action.slice(6), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("write", { path: rest.slice(0, i).trim(), content: rest.slice(i + 1) }), { stopReason: "toolUse" });
    }
    if (action.startsWith("BASH ")) return fauxAssistantMessage(fauxToolCall("bash", { command: action.slice(5) }), { stopReason: "toolUse" });
    if (action.startsWith("COMMIT ")) {
      const rest = action.slice(7), i = rest.indexOf("|");
      return fauxAssistantMessage(fauxToolCall("commit", {
        message: rest.slice(0, i).trim(), files: rest.slice(i + 1).split(",").map((s) => s.trim()),
      }), { stopReason: "toolUse" });
    }
    if (action === "SUBMIT") return fauxAssistantMessage(fauxToolCall("submit_output", { files: [], summary: "done" }), { stopReason: "toolUse" });
    return fauxAssistantMessage("idle.");
  };
  faux.appendResponses(Array.from({ length: 2000 }, () => reply as any));
  const m = faux.getModel();
  return { models, model: { provider: m.provider, modelId: m.id }, userMessages };
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;
let faux: ReturnType<typeof milestoneModels>;
let gitCmd: (...args: string[]) => string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-milestone-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GV_RESUME_DELAYS_MS = "[10,10,10,10,10]";
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GV_RESUME_DELAYS_MS;
});

const agent = (id: string, directive: string, outputs: string[], inputs: string[] = []): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files: outputs, summary: true },
});
const milestone = (directive: string, scope?: "graph" | "working-tree", approve = false): GraphNode => ({
  id: "m", title: "M", kind: "milestone", prompt: `DIRECTIVE: ${directive}`,
  milestone: { ...(scope ? { scope } : {}), approve }, input: { files: [] }, output: { files: [], summary: true },
});
const graphOf = (nodes: GraphNode[]): Graph => ({
  name: "g", goal: "milestone tests", version: 1, parallelCap: 2, nodes, edges: [],
});

async function setup(graph: Graph, failFirst = 0): Promise<void> {
  faux = milestoneModels(failFirst);
  dir = mkdtempSync(join(tmpdir(), "graphview-milestone-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({
    ...graph, defaultModel: `${faux.model.provider}/${faux.model.modelId}`,
  }, null, 2));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid",
    GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid",
  } });
  git("init", "-q");
  git("config", "user.name", "Example");
  git("config", "user.email", "example@example.invalid");
  writeFileSync(join(dir, "seed.txt"), "seed\n");
  git("add", "seed.txt");
  git("commit", "-q", "-m", "initial");
  gitCmd = git;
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
const waitDone = (name: string, ms = 90_000) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
}, ms);
const heldList = async (node: string) => ((await view("g"))?.inbox ?? []).filter((i: any) =>
  i.node === node && i.kind === "held" && !i.resolved) as any[];

describe("milestone conversations and scope", () => {
  it("a new agent's first message contains its upstream handoffs, not the continue note", async () => {
    const g = graphOf([
      agent("up", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      agent("down", "WRITE b.txt|B; SUBMIT", ["b.txt"], ["a.txt"]),
    ]);
    g.edges = [{ from: "up", to: "down", label: "a.txt" }];
    await setup(g);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.down.status).toBe("done");
    const first = faux.userMessages[faux.userMessages.length - 1]!;
    expect(first).toContain("# Upstream handoffs");
    expect(first).toContain('Node "up"');
    expect(first).toContain("a.txt");
    expect(first).not.toMatch(/Continue where you left off/);
  }, 90_000);

  it("a new milestone's first message lists its candidates and graph scope", async () => {
    const g = graphOf([agent("up", "WRITE a.txt|A; SUBMIT", ["a.txt"]), milestone("SUBMIT")]);
    g.edges = [{ from: "up", to: "m", label: "a.txt" }];
    await setup(g);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.m.status).toBe("done");
    const first = faux.userMessages.find((m) => m.includes('Node "m"'))!;
    expect(first).toMatch(/# Candidate files/);
    expect(first).toContain("- a.txt");
    expect(first).toContain("scope: graph");
    expect(first).not.toMatch(/Continue where you left off/);
  }, 90_000);

  it("a resumed milestone's continuation lists the current candidates", async () => {
    const g = graphOf([agent("up", "WRITE a.txt|A; SUBMIT", ["a.txt"]), milestone("SUBMIT")]);
    g.edges = [{ from: "up", to: "m", label: "a.txt" }];
    // The first milestone model call fails transiently; the retry continues the SAME conversation.
    await setup(g, 1);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const resumed = await until("milestone resume", async () => (await view("g"))?.nodes.m?.resumes === 1 ? true : null);
    expect(resumed).toBe(true);
    const done = await waitDone("g");
    expect(done.nodes.m.status).toBe("done");
    const items = (await engine!.items(done.nodes.m.conversationId!)).items as any[];
    const continuation = items.findLast((i) => i.kind === "user")!.text as string;
    expect(continuation).toMatch(/Continue where you left off/);
    expect(continuation).toMatch(/# Current candidate files/);
    expect(continuation).toContain("- a.txt");
  }, 90_000);

  it("two approved commits create separate held items; denying one does not decide the other", async () => {
    const g = graphOf([
      agent("up", "WRITE a.txt|A; WRITE b.txt|B; SUBMIT", ["a.txt", "b.txt"]),
      milestone("COMMIT first|a.txt; COMMIT second|b.txt; SUBMIT", "graph", true),
    ]);
    g.edges = [{ from: "up", to: "m", label: "a.txt" }];
    await setup(g);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const h1 = await until("first held commit", async () => (await heldList("m"))[0]);
    expect(h1.text).toContain("first");
    expect(h1.reason).toBe("milestone commit");
    expect((await post("/api/graphs/g/nodes/m/held", { taskId: h1.taskId, allow: true })).status).toBe(200);
    const h2 = await until("second held commit", async () => {
      const held = await heldList("m");
      return held.find((i) => i.taskId !== h1.taskId);
    });
    expect(h2.text).toContain("second");
    // Each tool call is its own durable task, so api.taskId is unique per call and so is its held-inbox decision key.
    expect(h2.taskId).not.toBe(h1.taskId);
    expect((await post("/api/graphs/g/nodes/m/held", { taskId: h2.taskId, allow: false })).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.m.status).toBe("done");
    expect(done.nodes.m.commits).toHaveLength(1);
    expect(gitCmd("log", "-1", "--format=%s").trim()).toBe("first");
  }, 90_000);

  it("working-tree scope commits a user edit, a deletion and an untracked file no node produced", async () => {
    const g = graphOf([
      agent("up", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      milestone("COMMIT user changes|edited.txt,deleted.txt,extra.txt; SUBMIT", "working-tree"),
    ]);
    g.edges = [{ from: "up", to: "m", label: "a.txt" }];
    await setup(g);
    writeFileSync(join(dir, "edited.txt"), "initial\n");
    writeFileSync(join(dir, "deleted.txt"), "initial\n");
    gitCmd("add", "edited.txt", "deleted.txt");
    gitCmd("commit", "-q", "-m", "user files");
    writeFileSync(join(dir, "edited.txt"), "edited by user\n");
    unlinkSync(join(dir, "deleted.txt"));
    writeFileSync(join(dir, "extra.txt"), "untracked\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.m.status).toBe("done");
    expect(done.nodes.m.commits).toHaveLength(1);
    expect(gitCmd("show", "--name-only", "--format=", "HEAD").split("\n").filter(Boolean).sort())
      .toEqual(["deleted.txt", "edited.txt", "extra.txt"]);
    const first = faux.userMessages.find((m) => m.includes('Node "m"'))!;
    expect(first).toContain("scope: working-tree");
    expect(first).toContain("- extra.txt");
    expect(first).toContain("- deleted.txt");
    expect(first).toContain("- edited.txt");
    expect(first).not.toContain("- seed.txt"); // committed and unchanged
  }, 90_000);

  it("graph scope does not offer user edits or untracked files", async () => {
    const g = graphOf([
      agent("up", "WRITE a.txt|A; SUBMIT", ["a.txt"]),
      milestone("SUBMIT"),
    ]);
    g.edges = [{ from: "up", to: "m", label: "a.txt" }];
    await setup(g);
    writeFileSync(join(dir, "extra.txt"), "not from a node\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const done = await waitDone("g");
    expect(done.nodes.m.status).toBe("done");
    const first = faux.userMessages.find((m) => m.includes('Node "m"'))!;
    expect(first).toContain("- a.txt");
    expect(first).not.toContain("- extra.txt");
    expect(done.nodes.m.commits ?? []).toHaveLength(0);
  }, 90_000);
});

describe("milestone as the graph PR", () => {
  it("describes the graph PR, ignores the old scope and gates the merge on approval", () => {
    const node: GraphNode = { id: "m", title: "M", kind: "milestone", prompt: "", milestone: { scope: "working-tree", approve: false },
      input: { files: [] }, output: { files: [], summary: true } };
    const graph: Graph = { name: "g", goal: "graph PR", version: 1, parallelCap: 2, nodes: [node], edges: [] };
    const first = graphPrFirstMessage({ graph, node, candidates: ["a.txt"], summaries: [], approve: false,
      baseBranch: "main", graphBranch: "gv/g/main", diffStat: "a.txt | 1 +" });
    expect(first).toContain("Milestone graph PR");
    expect(first).toContain("gv/g/main");
    expect(first).toContain("a.txt");
    expect(first).toContain("only after Allow");
    expect(first).not.toContain("commit(message");
    expect(graphPrResumeMessage({ candidates: [], approve: true, baseBranch: "main" })).toContain("Allow/Deny");
    expect(approvalText("Merge graph PR", [])).toContain("- (none)");
  });
});
