// Fork/workspace tests: a real git repo in a temp folder plus the deterministic faux node model.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetTestFakePodman } from "./run.ts";
import { resetPodmanCache } from "./podman.ts";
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

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-fork-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  for (const k of ["GRAPHVIEW_DATA_DIR", "GV_TEST_HOST_ISOLATION", "GV_TEST_FAKE_PODMAN"]) delete process.env[k];
});

function agent(id: string, directive: string, outputs: string[], inputs: string[] = []): GraphNode {
  return { id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files: outputs, summary: true } };
}
function commandNode(id: string, command: string, outputs: string[] = [], inputs: string[] = []): GraphNode {
  return { id, title: id, kind: "command", prompt: "", command, input: { files: inputs }, output: { files: outputs, summary: true } };
}

async function setup(graph: Graph, git: boolean) {
  const { models, model } = nodeModels();
  dir = mkdtempSync(join(tmpdir(), "graphview-fork-"));
  mkdirSync(join(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(join(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  if (git) {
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
  }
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
const worktreeDir = (source: string, root: string) => join(dataDir, "worktrees", "g", source, root);
const restart = async () => {
  await engine!.close();
  const { models, model } = nodeModels();
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
};

const joinNode = (id = "join", maxAttempts?: number): GraphNode => ({
  id, title: id, kind: "join", join: { mode: "merge-all" }, prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...(maxAttempts ? { maxAttempts } : {}),
});
/** source → (fork) left/right → join: a valid two-branch group. */
function forkGraph(source: GraphNode, left: GraphNode, right: GraphNode, join = joinNode()): Graph {
  return {
    name: "g", goal: "fork test", version: 1, parallelCap: 4,
    nodes: [source, left, right, join],
    edges: [
      { from: source.id, to: left.id, label: "base", fork: true },
      { from: source.id, to: right.id, label: "base", fork: true },
      { from: left.id, to: "join", label: "left" },
      { from: right.id, to: "join", label: "right" },
    ],
  };
}
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const worktreeCount = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;

describe("fork workspaces, command nodes and retries", () => {
  it("an uncommitted upstream output is visible in both branches; branches are isolated from each other and main", async () => {
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "WRITE shared.txt|left; SUBMIT", ["shared.txt"]),
      agent("right", "WRITE shared.txt|right; SUBMIT", ["shared.txt"]),
      joinNode("join", 1),
    ), true);
    const headBefore = git("rev-parse", "HEAD");
    const branchBefore = git("rev-parse", "--abbrev-ref", "HEAD");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.up.status).toBe("done");
    expect(v.nodes.left.status).toBe("done");
    expect(v.nodes.right.status).toBe("done");
    // Both branches changed shared.txt, so the join starts its resolver; with no instructions it cannot finish.
    expect(v.nodes.join.status).toBe("failed");
    expect(v.nodes.join.failure).toContain("no valid submit_output");
    expect(v.nodes.join.conflicts).toEqual(["shared.txt"]);
    expect(v.status).toBe("attention");
    for (const root of ["left", "right"]) {
      expect(readFileSync(join(worktreeDir("up", root), "base.txt"), "utf8")).toBe("base");
    }
    expect(readFileSync(join(worktreeDir("up", "left"), "shared.txt"), "utf8")).toBe("left");
    expect(readFileSync(join(worktreeDir("up", "right"), "shared.txt"), "utf8")).toBe("right");
    expect(existsSync(join(dir, "shared.txt"))).toBe(true); // the join applied both branches to main
    expect(v.nodes.up.workspace).toBe("main");
    expect(v.nodes.up.workspaceDir).toBe(dir);
    expect(v.nodes.left.workspace).toBe("up/left");
    expect(v.nodes.left.workspaceDir).toBe(worktreeDir("up", "left"));
    expect(v.nodes.left.kind).toBe("agent");
    expect(v.nodes.left.attempt).toBe(1);
    expect(v.nodes.left.maxAttempts).toBe(5);
    expect(v.nodes.join.workspace).toBe("main");
    expect(worktreeDir("up", "left").startsWith(dir)).toBe(false); // never inside the project

    // HEAD, the current branch and the real index are unchanged by the engine's snapshot/worktree work.
    expect(git("rev-parse", "HEAD")).toBe(headBefore);
    expect(git("rev-parse", "--abbrev-ref", "HEAD")).toBe(branchBefore);
    expect(git("diff", "--cached", "--name-only")).toBe("");
    expect(git("status", "--porcelain")).toContain("?? base.txt"); // still just an uncommitted working-tree file
  }, 120_000);

  it("a restart after the snapshot reuses the same worktrees; forgetGraph removes them", async () => {
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "ASK continue?; WRITE left.txt|L; SUBMIT", ["left.txt"]),
      agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
    ), true);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("left asks", async () => (await view("g"))?.inbox.some((i) => i.node === "left" && i.kind === "question" && !i.resolved));
    await until("right done", async () => (await view("g"))?.nodes.right?.status === "done");
    const count = worktreeCount();
    expect(count).toBe(3);
    // A marker proves the same folder (not a recreated worktree) is used after the restart.
    writeFileSync(join(worktreeDir("up", "left"), "marker.txt"), "kept");
    await restart();
    const parked = await until("question after restart", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "left" && i.kind === "question" && !i.resolved));
    expect(await engine!.run.answerQuestion("g", "left", parked.taskId!, "yes")).toBe(true);
    // The branch keeps working in the same worktree after the restart.
    await until("left done", async () => (await view("g"))?.nodes.left?.status === "done");
    expect(readFileSync(join(worktreeDir("up", "left"), "marker.txt"), "utf8")).toBe("kept");
    expect(readFileSync(join(worktreeDir("up", "left"), "left.txt"), "utf8")).toBe("L");
    const v = await waitDone("g");
    expect(v.nodes.left.status).toBe("done");
    expect(v.nodes.left.workspaceDir).toBe(worktreeDir("up", "left"));
    // The clean join merges both branches into main and then removes the group's worktrees.
    expect(v.nodes.join.status).toBe("done");
    expect(readFileSync(join(dir, "left.txt"), "utf8")).toBe("L");
    expect(worktreeCount()).toBe(1);
    expect(existsSync(worktreeDir("up", "left"))).toBe(false);

    await engine!.run.forgetGraph("g");
    expect(existsSync(worktreeDir("up", "left"))).toBe(false);
    expect(existsSync(worktreeDir("up", "right"))).toBe(false);
    expect(worktreeCount()).toBe(1);
  }, 120_000);

  it("a command node runs bash in its workspace without a conversation, records exitCode and validates outputs", async () => {
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      commandNode("left", "cat base.txt > report.txt; pwd > where.txt; echo hello-from-left", ["report.txt", "where.txt"]),
      commandNode("right", "printf '%s' 'other' > report.txt", ["report.txt"]),
      joinNode("join", 1),
    ), true);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.left.status).toBe("done");
    expect(v.nodes.left.kind).toBe("command");
    expect(v.nodes.left.exitCode).toBe(0);
    expect(v.nodes.left.summary).toMatch(/^exit 0\n[\s\S]*hello-from-left/);
    expect(v.nodes.left.outputFiles).toEqual(["report.txt", "where.txt"]);
    expect(readFileSync(join(worktreeDir("up", "left"), "report.txt"), "utf8")).toBe("base");
    expect(realpathSync(readFileSync(join(worktreeDir("up", "left"), "where.txt"), "utf8").trim())).toBe(realpathSync(worktreeDir("up", "left")));
    expect(readFileSync(join(worktreeDir("up", "right"), "report.txt"), "utf8")).toBe("other");
    // Both branches changed report.txt, so the join leaves a conflict for its resolver in main.
    expect(v.nodes.join.conflicts).toEqual(["report.txt"]);
    expect(readFileSync(join(dir, "report.txt"), "utf8")).toContain("<<<<<<<");
    expect(readFileSync(join(dir, "where.txt"), "utf8").trim()).toBe(worktreeDir("up", "left"));
    expect(v.nodes.left.conversationId).toBeNull(); // no LLM, no conversation
  }, 120_000);

  it("a non-zero command exit fails the node; a blocked command fails without running", async () => {
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      commandNode("left", "echo boom; exit 7"),
      commandNode("right", "echo ran > ran.txt; git commit -m evil"),
    ), true);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    // The join still waits for its inputs (a Retry could fix them), so the run itself stays open.
    const v = await until("both branches failed", async () => {
      const x = await view("g");
      return x?.nodes.left?.status === "failed" && x.nodes.right?.status === "failed" ? x : null;
    });
    expect(v.nodes.left.status).toBe("failed");
    expect(v.nodes.left.exitCode).toBe(7);
    expect(v.nodes.left.failure).toMatch(/exit 7[\s\S]*boom/);
    expect(v.nodes.right.status).toBe("failed");
    expect(v.nodes.right.failure).toMatch(/Command blocked.*git history/s);
    expect(existsSync(join(worktreeDir("up", "right"), "ran.txt"))).toBe(false);
    expect(v.nodes.join.status).toBe("waiting"); // its inputs never finished
    expect(v.inbox.filter((i) => i.kind === "failed" && !i.resolved).map((i) => i.node).sort()).toEqual(["left", "right"]);
  }, 120_000);

  it("a held command waits in the inbox for decideHeld; Allow runs it", async () => {
    await setup({
      name: "g", goal: "held", version: 1, parallelCap: 2, edges: [],
      nodes: [commandNode("risky", "mkdir -p scratch; rm -rf scratch; echo cleaned > done.txt", ["done.txt"])],
    }, false);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("held command", async () =>
      (await view("g"))?.inbox.find((i) => i.node === "risky" && i.kind === "held" && !i.resolved));
    expect(item.text).toContain("rm -rf scratch");
    expect(existsSync(join(dir, "done.txt"))).toBe(false); // nothing ran before Allow
    expect(await engine!.run.decideHeld("g", "risky", item.taskId!, true)).toBe(true);
    const v = await waitDone("g");
    expect(v.nodes.risky.status).toBe("done");
    expect(readFileSync(join(dir, "done.txt"), "utf8").trim()).toBe("cleaned");
  }, 120_000);

  it("maxAttempts=2 auto-retries a failing check once, then succeeds without an inbox failure", async () => {
    const flaky: GraphNode = {
      ...agent("up", "WRITE base.txt|base; SUBMIT; SUBMIT; SUBMIT", ["base.txt"]), maxAttempts: 2,
      // Fails the first time (and leaves a marker), passes the second time.
      output: { files: ["base.txt"], summary: true, check: "test -f retry-marker || { echo first > retry-marker; exit 1; }" },
    };
    const cmd: GraphNode = { ...commandNode("cmd", "test -f cmd-marker || { echo x > cmd-marker; exit 3; }"), maxAttempts: 2 };
    await setup({ name: "g", goal: "retry", version: 1, parallelCap: 2, nodes: [flaky, cmd], edges: [] }, false);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.up.status).toBe("done");
    expect(v.nodes.up.attempt).toBe(2);
    expect(v.nodes.up.maxAttempts).toBe(2);
    expect(v.nodes.cmd.status).toBe("done");
    expect(v.nodes.cmd.attempt).toBe(2);
    expect(v.inbox.filter((i) => i.kind === "failed")).toEqual([]);
  }, 120_000);

  it("after the last attempt the failure goes to the inbox, and manual Retry gives one more attempt", async () => {
    const cmd: GraphNode = { ...commandNode("cmd", "n=$(cat count 2>/dev/null || echo 0); n=$((n+1)); echo $n > count; test $n -ge 3"), maxAttempts: 2 };
    await setup({ name: "g", goal: "retry", version: 1, parallelCap: 2, nodes: [cmd], edges: [] }, false);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.cmd.status).toBe("failed");
    expect(v.nodes.cmd.attempt).toBe(2);
    expect(v.inbox.filter((i) => i.kind === "failed" && !i.resolved)).toHaveLength(1);
    expect((await engine!.run.retryNode("g", "cmd")).ok).toBe(true);
    const after = await until("retried", async () => {
      const x = await view("g");
      return x?.nodes.cmd.status === "done" ? x : null;
    });
    expect(after.nodes.cmd.attempt).toBe(3);
    expect(readFileSync(join(dir, "count"), "utf8").trim()).toBe("3");
  }, 120_000);

  it("Pause kills a running command's process group and resume re-runs it", async () => {
    await setup({
      name: "g", goal: "pause", version: 1, parallelCap: 2, edges: [],
      nodes: [commandNode("slow", "echo $$ > pid.txt; if test -f again; then echo ok > out.txt; else touch again; sleep 60; fi", ["out.txt"])],
    }, false);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const pid = await until("command started", () => existsSync(join(dir, "pid.txt")) && Number(readFileSync(join(dir, "pid.txt"), "utf8").trim()));
    expect((await post("/api/graphs/g/run/pause")).status).toBe(200);
    const alive = () => { try { process.kill(-pid, 0); return true; } catch { return false; } };
    await until("process group gone", () => !alive(), 15_000);
    expect((await view("g"))?.nodes.slow.status).toBe("waiting");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.slow.status).toBe("done");
    expect(v.nodes.slow.attempt).toBe(1); // a pause is not a failed attempt
  }, 120_000);

  it("linked node_modules is never reported or merged when gitignore ignores only directories", async () => {
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
      agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
    ), true);
    writeFileSync(join(dir, ".gitignore"), "node_modules/\n");
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(dir, "node_modules/pkg/index.js"), "module.exports = 1\n");
    git("add", "-A");
    git("commit", "-qm", "ignore deps");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    expect(v.nodes.join.conflicts ?? []).toEqual([]);
    expect(v.nodes.join.summary).not.toContain("node_modules");
    expect(v.nodes.join.summary).toContain("left.txt, right.txt");
    expect(existsSync(join(dir, "node_modules", "pkg", "index.js"))).toBe(true);
    expect(readFileSync(join(dir, "node_modules/pkg/index.js"), "utf8")).toBe("module.exports = 1\n");
    expect(worktreeCount()).toBe(1);
  }, 120_000);

  it("a graph with a fork in a non-git folder fails startRun with a readable error", async () => {
    await setup(forkGraph(agent("up", "SUBMIT", []), agent("left", "SUBMIT", []), agent("right", "SUBMIT", [])), false);
    const r = await post("/api/graphs/g/run");
    expect(r.status).toBe(409);
    expect(r.body.errors[0]).toMatch(/fork edges or milestones.*git repository/);
    expect(await view("g")).toBeNull(); // nothing started
  });

  it("a node conversation has no turn limit: more than 40 tool rounds complete", async () => {
    const actions = Array.from({ length: 45 }, (_, i) => `WRITE many/f${i}.txt|v${i}`);
    await setup({
      name: "g", goal: "no turn limit", version: 1, parallelCap: 2,
      nodes: [agent("long", [...actions, "SUBMIT"].join("; "), ["many/*.txt"])], edges: [],
    }, false);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.long.status).toBe("done");
    expect(v.nodes.long.outputFiles).toHaveLength(45);
  }, 180_000);
});


describe("branch-model forks and joins", () => {
  beforeEach(() => {
    process.env.GV_TEST_HOST_ISOLATION = "0";
    process.env.GV_TEST_FAKE_PODMAN = "1";
    resetTestFakePodman();
    resetPodmanCache();
  });

  it("forks become lanes and branches, and the join merges them into the graph branch", async () => {
    const quick = (id: string, directive: string, outputs: string[]) => ({ ...agent(id, directive, outputs), review: false });
    await setup(forkGraph(
      quick("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      quick("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
      quick("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
      { ...joinNode("join", 1), prompt: "DIRECTIVE: SUBMIT", review: false },
    ), true);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.up.status).toBe("done");
    expect(v.nodes.left.status).toBe("done");
    expect(v.nodes.right.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    for (const root of ["left", "right"]) expect(git("rev-parse", "--verify", `gv/g/f/${root}`)).toMatch(/^[0-9a-f]{40}$/);
    const lanes = Object.values(v.lanes ?? {});
    expect(lanes.length).toBeGreaterThanOrEqual(4);
    expect(lanes.every((l: any) => existsSync(join(l.dir, ".git")))).toBe(true);
    const branchFiles = git("ls-tree", "-r", "--name-only", "gv/g/main").split("\n");
    expect(branchFiles).toContain("base.txt");
    expect(branchFiles).toContain("left.txt");
    expect(branchFiles).toContain("right.txt");
  }, 120_000);
});
