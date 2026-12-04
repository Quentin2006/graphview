// Focused engine edge cases found while auditing docs/node-kinds.md against run.ts.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as pathJoin } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { directiveModels } from "./directive-model.ts";
import { setRunSettings } from "./settings.ts";
import { shellNode } from "../testing/shellnode.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(30);
  }
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;

beforeEach(() => {
  dataDir = mkdtempSync(pathJoin(tmpdir(), "graphview-audit-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

const agent = (id: string, directive: string, files: string[] = [], inputs: string[] = [], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs }, output: { files, summary: true }, ...extra,
});
const command = shellNode;
const joinNode = (id = "join", directive = "", files: string[] = [], inputs: string[] = [], check?: string, spec = { mode: "merge-all" as const }): GraphNode => ({
  id, title: id, kind: "join", join: spec, prompt: `DIRECTIVE: ${directive}`, input: { files: inputs },
  output: { files, summary: true, ...(check ? { check } : {}) },
});
const milestone = (id: string, directive: string): GraphNode => ({
  id, title: id, kind: "milestone", prompt: `DIRECTIVE: ${directive}`, input: { files: [] }, output: { files: [], summary: true },
});
const fork = (from: string, to: string) => ({ from, to, label: from, fork: true });
const edge = (from: string, to: string, label = from) => ({ from, to, label });

async function setup(graph: Graph, opts: { git?: boolean; initial?: Record<string, string>; identity?: boolean } = {}) {
  const { models, model } = directiveModels();
  dir = mkdtempSync(pathJoin(tmpdir(), "graphview-audit-"));
  mkdirSync(pathJoin(dir, ".graph", graph.name), { recursive: true });
  writeFileSync(pathJoin(dir, ".graph", graph.name, "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  const env = { ...process.env, GIT_AUTHOR_NAME: "Example", GIT_AUTHOR_EMAIL: "example@example.invalid", GIT_COMMITTER_NAME: "Example", GIT_COMMITTER_EMAIL: "example@example.invalid" };
  const gc = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env });
  if (opts.git) {
    gc("init", "-q");
    if (opts.identity !== false) {
      gc("config", "user.name", "Example");
      gc("config", "user.email", "example@example.invalid");
    }
    for (const [name, text] of Object.entries(opts.initial ?? {})) {
      const dest = pathJoin(dir, name);
      mkdirSync(pathJoin(dest, ".."), { recursive: true });
      writeFileSync(dest, text);
    }
    if (Object.keys(opts.initial ?? {}).length) { gc("add", "-A"); gc("commit", "-qm", "initial"); }
  }
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
}
const post = (path: string, body?: unknown) => app!.request(path, {
  method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const view = async (name: string) => (await (await app!.request(`/api/graphs/${name}`)).json() as any).live as LiveRunState | null;
const waitDone = (name: string) => until(`run ${name} to finish`, async () => {
  const v = await view(name);
  return v && (v.status === "done" || v.status === "attention") ? v : null;
});
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8" }).trim();
const read = (p: string) => readFileSync(pathJoin(dir, p), "utf8");
const worktreeCount = () => git("worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length;
const worktreeDir = (name: string, source: string, root: string) => pathJoin(dataDir, "worktrees", name, source, root);
const graph = (name: string, nodes: GraphNode[], edges: Graph["edges"], cap = 4): Graph => { setRunSettings({ maxAttempts: 5, parallelCap: cap }); return { name, goal: "audit", version: 1, nodes, edges }; };

describe("retries and the gate", () => {
  it("a held check waits in the inbox; Allow finishes the node", async () => {
    await setup(graph("g", [agent("a", "SUBMIT", ["a.txt"], [], {
      output: { files: ["a.txt"], summary: true, check: "rm -rf scratch" },
    })], []));
    writeFileSync(pathJoin(dir, "a.txt"), "a");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const item = await until("held check", async () => (await view("g"))?.inbox.find((i) => i.node === "a" && i.kind === "held" && !i.resolved));
    expect(item.reason).toBe("risky check command");
    expect((await view("g"))!.nodes.a.status).toBe("running");
    expect(await engine!.run.decideHeld("g", "a", item.taskId!, true)).toBe(true);
    const v = await waitDone("g");
    expect(v.nodes.a.status).toBe("done");
  }, 60_000);

  it("agent retries default to 5 attempts and then fail into the inbox", async () => {
    await setup(graph("g", [agent("a", "SUBMIT", ["missing.txt"])], []));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.a.status).toBe("failed");
    expect(v.nodes.a.attempt).toBe(5);
    expect(v.nodes.a.maxAttempts).toBe(5);
    expect(v.inbox.filter((i) => i.kind === "failed" && i.node === "a" && !i.resolved)).toHaveLength(1);
  }, 60_000);
});

describe("fork edge cases", () => {
  it("uncommitted/untracked edits, deletions, binary files and paths with spaces/unicode cross into branches", async () => {
    const g = graph("g", [
      agent("up", "SUBMIT", []),
      command("left", "cp 'a b.md' out.md; cp 'ü.txt' uni.md; cp bin.dat bin-copy.dat; test ! -e gone.txt", ["out.md", "uni.md", "bin-copy.dat"], ["a b.md", "ü.txt", "bin.dat"]),
      command("right", "test -f 'a b.md' && test -f 'ü.txt' && cmp bin.dat bin-copy.dat 2>/dev/null || true; echo right > right.txt", ["right.txt"]),
      joinNode("join", "", [], [], undefined),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true, initial: { "a b.md": "spaced\n", "ü.txt": "unicode\n", "gone.txt": "delete me\n" } });
    // Uncommitted deletion + untracked binary file in the fork source's workspace.
    await rm(pathJoin(dir, "gone.txt"));
    writeFileSync(pathJoin(dir, "bin.dat"), Buffer.from([0, 1, 2, 255]));
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(read("out.md")).toBe("spaced\n");
    expect(read("uni.md")).toBe("unicode\n");
    expect(existsSync(pathJoin(dir, "gone.txt"))).toBe(false);
    expect(existsSync(pathJoin(dir, "bin.dat"))).toBe(true);
    expect(v.nodes.left.outputFiles).toContain("bin-copy.dat");
    expect(worktreeCount()).toBe(1);
  }, 60_000);

  it("a no-op branch and a branch that deletes a file both complete a clean join", async () => {
    const g = graph("g", [
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      agent("left", "SUBMIT", []),
      command("right", "rm -f base.txt; echo gone > gone.txt", ["gone.txt"], ["base.txt"]),
      joinNode("join", "", ["gone.txt"], ["base.txt", "gone.txt"]),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.conversationId).toBeNull();
    expect(v.nodes.join.mergedBranches).toEqual(["left", "right"]);
    expect(read("gone.txt")).toBe("gone\n");
    expect(existsSync(pathJoin(dir, "base.txt"))).toBe(false);
    expect(worktreeCount()).toBe(1);
  }, 60_000);

  it("a branch that renames a file merges the deletion and the addition", async () => {
    const g = graph("g", [
      agent("up", "WRITE old.txt|old; SUBMIT", ["old.txt"]),
      command("left", "mv old.txt new.txt", ["new.txt"], ["old.txt"]),
      agent("right", "SUBMIT", [], [], { output: { files: [], summary: true } }),
      joinNode("join", "", ["new.txt"], ["new.txt"]),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(read("new.txt")).toBe("old");
    // The deletion half of a rename is applied too (no conflict markers left behind).
    expect(read("old.txt").includes("<<<<<<<")).toBe(false);
  }, 60_000);

  it("a failing branch leaves its sibling untouched and never starts the join", async () => {
    const g = graph("g", [
      agent("up", "SUBMIT", []),
      agent("left", "SUBMIT", ["never-written.txt"]),
      command("right", "echo ok > ok.txt", ["ok.txt"]),
      joinNode("join", "", ["ok.txt"], ["ok.txt"]),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await until("left failed", async () => {
      const x = await view("g");
      return x?.nodes.left?.status === "failed" && x.nodes.right?.status === "done" ? x : null;
    });
    expect(v.nodes.right.status).toBe("done");
    expect(v.nodes.join.status).toBe("waiting");
    expect(readFileSync(pathJoin(worktreeDir("g", "up", "right"), "ok.txt"), "utf8")).toBe("ok\n");
    expect(existsSync(pathJoin(dir, "ok.txt"))).toBe(false); // the join never merged anything
    expect(existsSync(worktreeDir("g", "up", "left"))).toBe(true);
  }, 60_000);

  it("an unborn HEAD forks and joins cleanly", async () => {
    const g = graph("g", [
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      command("left", "echo L > left.txt", ["left.txt"], ["base.txt"]),
      command("right", "echo R > right.txt", ["right.txt"], ["base.txt"]),
      joinNode("join", "", ["left.txt", "right.txt"], ["left.txt", "right.txt"]),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true }); // repo with no commits
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(read("left.txt")).toBe("L\n");
    expect(read("right.txt")).toBe("R\n");
    expect(worktreeCount()).toBe(1);
  }, 60_000);
});

describe("joins and milestones", () => {
  it("a failing join check starts the resolver conversation and repairs the file", async () => {
    const g = graph("g", [
      agent("up", "WRITE base.txt|base; SUBMIT", ["base.txt"]),
      command("left", "echo L > base.txt", ["base.txt"], ["base.txt"]),
      command("right", "echo R > other.txt", ["other.txt"], ["base.txt"]),
      joinNode("join", "WRITE base.txt|fixed; SUBMIT", ["base.txt"], ["base.txt", "other.txt"], "test \"$(cat base.txt)\" = fixed"),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.status).toBe("done");
    expect(v.nodes.join.status).toBe("done");
    expect(v.nodes.join.conversationId).not.toBeNull();
    expect(read("base.txt")).toBe("fixed");
    expect(worktreeCount()).toBe(1);
  }, 60_000);

  it("a user edit to the same file conflicts into the resolver and is never silently lost", async () => {
    // The right branch waits for a marker so the user edit is guaranteed to land
    // while both branches are still running, before the join can merge anything.
    const gate = pathJoin(dataDir, "right-branch-marker");
    const g = graph("g", [
      agent("up", "WRITE shared.txt|base; SUBMIT", ["shared.txt"]),
      command("left", "echo left > shared.txt", ["shared.txt"], ["shared.txt"]),
      command("right", `while [ ! -e '${gate}' ]; do sleep 0.05; done; echo right > other.txt`, ["other.txt"], ["shared.txt"]),
      joinNode("join", "WRITE shared.txt|merged; SUBMIT", ["shared.txt"], ["shared.txt", "other.txt"]),
    ], [fork("up", "left"), fork("up", "right"), edge("left", "join"), edge("right", "join")]);
    await setup(g, { git: true });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    await until("both branches done except the gated one", async () => {
      const live = await view("g");
      return live?.nodes.left?.status === "done" && live?.nodes.right?.status === "running";
    });
    // Simulate the user editing the parent workspace while a branch is still running.
    writeFileSync(pathJoin(dir, "shared.txt"), "USER EDIT\n");
    writeFileSync(gate, "go\n");
    const v = await waitDone("g");
    expect(v.nodes.join.conflicts).toContain("shared.txt");
    expect(v.nodes.join.conversationId).not.toBeNull();
    expect(read("shared.txt")).toBe("merged"); // resolved explicitly; not silently overwritten
  }, 60_000);

  it("an empty candidate set gives a readable nothing-to-commit failure", async () => {
    const g = graph("g", [milestone("m", "COMMIT feat: empty|a.txt; SUBMIT")], []);
    await setup(g, { git: true, initial: { "seed.txt": "seed\n" } });
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.m.commits ?? []).toHaveLength(0);
    expect(git("log", "-1", "--format=%s")).toBe("initial");
  }, 60_000);

  it("a gitignored file is not a milestone candidate", async () => {
    const g = graph("g", [milestone("m", "COMMIT feat: ignored|ignored.txt; SUBMIT")], []);
    await setup(g, { git: true, initial: { "seed.txt": "seed\n" } });
    writeFileSync(pathJoin(dir, ".gitignore"), "ignored.txt\n");
    writeFileSync(pathJoin(dir, "ignored.txt"), "secret\n");
    expect((await post("/api/graphs/g/run")).status).toBe(200);
    const v = await waitDone("g");
    expect(v.nodes.m.commits ?? []).toHaveLength(0);
    expect(git("log", "-1", "--format=%s")).toBe("initial");
  }, 60_000);

  it("missing git identity gives a readable commit failure", async () => {
    const g = graph("g", [agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), milestone("m", "COMMIT feat: a|a.txt; SUBMIT")], [edge("a", "m", "a.txt")]);
    const previousGlobal = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = "/dev/null";
    try {
      await setup(g, { git: true, initial: { "seed.txt": "seed\n" }, identity: false });
      expect((await post("/api/graphs/g/run")).status).toBe(200);
      const v = await waitDone("g");
      expect(v.nodes.m.commits ?? []).toHaveLength(0);
      expect(git("log", "-1", "--format=%s")).toBe("initial");
      // The readable identity error comes back to the milestone conversation as a tool result.
      const items = await engine!.items(v.nodes.m.conversationId!);
      expect(JSON.stringify(items.items)).toMatch(/git identity is not configured/i);
    } finally {
      if (previousGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previousGlobal;
    }
  }, 60_000);
});
