// Fork/workspace tests: a real git repo in a temp folder plus the deterministic faux node model.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { resetTestFakePodman, RunDoc } from "./run.ts";
import { resetPodmanCache } from "./podman.ts";
import { runSettings, setRunSettings } from "./settings.ts";
import { systemGitRunner, type GitRunner } from "./gitflow.ts";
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

async function setup(graph: Graph, git: boolean, opts: { gitRunner?: GitRunner } = {}) {
  setRunSettings({ ...runSettings(), parallelCap: 4 });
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
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }), ...(opts.gitRunner ? { gitRunner: opts.gitRunner } : {}) });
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
const restart = async (before?: () => Promise<void>) => {
  await engine!.close();
  await before?.();
  const { models, model } = nodeModels();
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
};

/** Read or rewrite a run doc while no engine owns the data dir. */
async function withStoredRun<T>(fn: (harness: Harness) => Promise<T>): Promise<T> {
  const { models } = nodeModels();
  const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
  const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
  try { return await fn(harness); }
  finally { await harness.close(BACKGROUND_CONTEXT); await storage.close(BACKGROUND_CONTEXT).catch(() => {}); }
}
const storedRun = (name: string) => withStoredRun((harness) => harness.snapshot(RunDoc, name, BACKGROUND_CONTEXT));
const editStoredRun = (name: string, mutate: (doc: any) => void) => withStoredRun(async (harness) => {
  await harness.commit(async (tx) => { mutate(await tx.doc(RunDoc, name, name)); }, BACKGROUND_CONTEXT);
});

const joinNode = (id = "join"): GraphNode => ({
  id, title: id, kind: "join", join: { mode: "merge-all" }, prompt: "", input: { files: [] }, output: { files: [], summary: true },
});
/** source → (fork) left/right → join: a valid two-branch group. */
function forkGraph(source: GraphNode, left: GraphNode, right: GraphNode, join = joinNode()): Graph {
  return {
    name: "g", goal: "fork test", version: 1, 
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

describe("fork workspaces and retries", () => {
  it("an uncommitted upstream output is visible in both branches; branches are isolated from each other and main", async () => {
    setRunSettings({ maxAttempts: 1 }); // the conflicting join cannot finish: stop it on the first attempt
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "WRITE shared.txt|left; SUBMIT", ["shared.txt"]),
      agent("right", "WRITE shared.txt|right; SUBMIT", ["shared.txt"]),
      joinNode("join"),
    ), true);
    const headBefore = git("rev-parse", "HEAD");
    const branchBefore = git("rev-parse", "--abbrev-ref", "HEAD");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.up.status).toBe("done");
    expect(v.nodes.left.status).toBe("done");
    expect(v.nodes.right.status).toBe("done");
    // Both branches changed shared.txt, so the join starts its resolver; with no instructions it cannot finish.
    expect(v.nodes.join.status).toBe("needs-user");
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
    expect(v.nodes.left.maxAttempts).toBe(1);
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

  it("re-prompts a failing check once, then succeeds within the same attempt", async () => {
    setRunSettings({ maxAttempts: 2 });
    const flaky: GraphNode = {
      ...agent("up", "WRITE base.txt|base; SUBMIT; SUBMIT; SUBMIT", ["base.txt"]),
      // Fails the first time (and leaves a marker), passes the second time.
      output: { files: ["base.txt"], summary: true, check: "test -f retry-marker || { echo first > retry-marker; exit 1; }" },
    };
    await setup({ name: "g", goal: "retry", version: 1, nodes: [flaky], edges: [] }, false);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.up.status).toBe("done");
    expect(v.nodes.up.attempt).toBe(1);
    expect(v.nodes.up.checkFailures).toBe(1);
    expect(v.nodes.up.maxAttempts).toBe(2);
    expect(v.inbox.filter((i) => i.kind === "failed")).toEqual([]);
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

  it("refuses to start a fanout or reduce graph until the engine supports it", async () => {
    await setup({
      name: "g", goal: "fanout", version: 1,
      nodes: [
        agent("up", "SUBMIT", ["items.json"]),
        { id: "f", title: "f", prompt: "", kind: "fanout", fanout: { listFile: "items.json" }, input: { files: [] }, output: { files: [], summary: true } },
        agent("body", "SUBMIT", ["reports/{{index}}.md"]),
        { id: "r", title: "r", prompt: "", kind: "join", join: { mode: "reduce" }, input: { files: [] }, output: { files: ["reduced.md"], summary: true } },
      ],
      edges: [
        { from: "up", to: "f", label: "items" },
        { from: "f", to: "body", label: "each" },
        { from: "body", to: "r", label: "all" },
      ],
    }, false);
    // The flag cannot make it runnable while the engine wiring is missing.
    setRunSettings({ ...runSettings(), fanOutEnabled: true });
    const r = await post("/api/graphs/g/run");
    expect(r.status).toBe(409);
    expect(r.body.errors[0]).toMatch(/fan-out or reduce/);
    expect(await view("g")).toBeNull(); // nothing started
  });

  it("a node conversation has no turn limit: more than 40 tool rounds complete", async () => {
    const actions = Array.from({ length: 45 }, (_, i) => `WRITE many/f${i}.txt|v${i}`);
    await setup({
      name: "g", goal: "no turn limit", version: 1, 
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
    const quick = (id: string, directive: string, outputs: string[]) => agent(id, directive, outputs);
    await setup(forkGraph(
      quick("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      quick("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
      quick("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
      { ...joinNode("join"), prompt: "DIRECTIVE: SUBMIT" },
    ), true);
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.up.status).toBe("done");
    expect(v.nodes.left.status).toBe("done");
    expect(v.nodes.right.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    const source = git("rev-parse", "gv/g/l/up");
    for (const root of ["left", "right"]) expect(git("rev-parse", `gv/g/f/${root}^`)).toBe(source);
    expect(v.nodes.join.conversationId).toBeNull();
    const lanes = Object.values(v.lanes ?? {});
    expect(lanes.length).toBeGreaterThanOrEqual(4);
    expect(lanes.every((l: any) => existsSync(join(l.dir, ".git")))).toBe(true);
    const branchFiles = git("ls-tree", "-r", "--name-only", "gv/g/main").split("\n");
    expect(branchFiles).toContain("base.txt");
    expect(branchFiles).toContain("left.txt");
    expect(branchFiles).toContain("right.txt");
  }, 120_000);

  it("a restart after a merge commit keeps that branch's changed files", async () => {
    // The real merge runs, then the process dies before merged/branchFiles are persisted.
    const crashAfterMerge: GitRunner = async (args, cwd, env, opts) => {
      const result = await systemGitRunner(args, cwd, env, opts);
      if (result.ok && args[0] === "merge" && args.includes("--no-edit")) throw new Error("simulated crash after the merge commit");
      return result;
    };
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
      agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
      { ...joinNode("join"), prompt: "DIRECTIVE: SUBMIT" },
    ), true, { gitRunner: crashAfterMerge });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const failed = await until("join to fail after the merge", async () => {
      const v = await view("g");
      return v?.nodes.join?.status === "failed" ? v : null;
    });
    expect(failed.nodes.join.mergedBranches).toBeUndefined(); // merge commit exists, state was not recorded
    await restart();
    expect((await post("/api/graphs/g/nodes/join/retry")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    const items = (await engine!.items(v.nodes.join.conversationId!)).items as any[];
    const firstUser = items.find((i) => i.kind === "user");
    const changed = /changed files: (.*)/i.exec(firstUser?.text ?? "")?.[1] ?? "";
    expect(changed).toContain("left.txt");
    expect(changed).toContain("right.txt");
  }, 120_000);

  it("a legacy join state without bases recovers an already-merged branch's changed files", async () => {
    const crashAfterMerge: GitRunner = async (args, cwd, env, opts) => {
      const result = await systemGitRunner(args, cwd, env, opts);
      if (result.ok && args[0] === "merge" && args.includes("--no-edit")) throw new Error("simulated crash after the merge commit");
      return result;
    };
    await setup(forkGraph(
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
      agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
      { ...joinNode("join"), prompt: "DIRECTIVE: SUBMIT" },
    ), true, { gitRunner: crashAfterMerge });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("join to fail after the merge", async () => (await view("g"))?.nodes.join?.status === "failed");
    // The pre-fix code wrote no bases: strip it so this looks like a crash under the old code, upgraded and retried.
    await restart(async () => {
      const doc = (await storedRun("g"))!;
      expect(doc.joins.join.merged).toEqual([]);
      expect(doc.joins.join.bases).toBeTruthy();
      await editStoredRun("g", (d) => { delete d.joins.join.bases; });
    });
    expect((await post("/api/graphs/g/nodes/join/retry")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    await engine!.close();
    engine = undefined;
    const doc = (await storedRun("g"))!;
    expect(doc.joins.join.branchFiles.left).toContain("left.txt");
    expect(doc.joins.join.branchFiles.right).toContain("right.txt");
  }, 120_000);

  it("a legacy join state without bases keeps an already-merged head's files when another head of the same root merges", async () => {
    const crashAfterMerge: GitRunner = async (args, cwd, env, opts) => {
      const result = await systemGitRunner(args, cwd, env, opts);
      if (result.ok && args[0] === "merge" && args.includes("--no-edit")) throw new Error("simulated crash after the merge commit");
      return result;
    };
    // Two heads ("left", "left2") in the same branch root: the first is already merged when the retry
    // merges the second, so the pass-level diff alone would lose the first head's file.
    const multiHead: Graph = {
      name: "g", goal: "multi-head legacy join", version: 1,
      nodes: [
        agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
        agent("left", "WRITE left.txt|L; SUBMIT", ["left.txt"]),
        agent("left2", "WRITE left2.txt|L2; SUBMIT", ["left2.txt"]),
        agent("right", "WRITE right.txt|R; SUBMIT", ["right.txt"]),
        { ...joinNode("join"), prompt: "DIRECTIVE: SUBMIT" },
      ],
      edges: [
        { from: "up", to: "left", label: "base", fork: true },
        { from: "up", to: "right", label: "base", fork: true },
        { from: "left", to: "left2", label: "next" },
        { from: "left", to: "join", label: "left" },
        { from: "left2", to: "join", label: "left2" },
        { from: "right", to: "join", label: "right" },
      ],
    };
    await setup(multiHead, true, { gitRunner: crashAfterMerge });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("join to fail after the merge", async () => (await view("g"))?.nodes.join?.status === "failed");
    // Mimic a crash under the old code (no bases) after the first head was already merged.
    await restart(async () => {
      const doc = (await storedRun("g"))!;
      expect(doc.joins.join.merged).toEqual([]);
      expect(doc.joins.join.bases).toBeTruthy();
      await editStoredRun("g", (d) => { delete d.joins.join.bases; });
    });
    expect((await post("/api/graphs/g/nodes/join/retry")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    await engine!.close();
    engine = undefined;
    const doc = (await storedRun("g"))!;
    expect(doc.joins.join.branchFiles.left).toEqual(expect.arrayContaining(["left.txt", "left2.txt"]));
  }, 120_000);
});
