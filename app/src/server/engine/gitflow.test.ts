import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { attachLaneClone, commitAll, createCheckpointCommit, deleteGraphBranches, ensureGraphBranch, ensureGraphBranchAt, fetchToHost,
  listRunRefs, mergeInLane, mergeIntoTarget, preserveRef, pruneRunRefs, rewindLane, stashLane, systemGitRunner, type GitRunner } from "./gitflow.ts";

const run = promisify(execFile);
const git = (dir: string, ...args: string[]) => run("git", args, { cwd: dir });
const write = async (dir: string, path: string, text: string) => {
  const dest = join(dir, path);
  await mkdir(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
  await writeFile(dest, text, "utf8");
};
const read = (dir: string, path: string) => readFile(join(dir, path), "utf8");
const head = async (dir: string, ref = "HEAD") => (await git(dir, "rev-parse", ref)).stdout.trim();

let root: string;
let host: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "graphview-gf-test-"));
  host = join(root, "host");
  await mkdir(host, { recursive: true });
  await git(host, "init", "-q", "-b", "main");
  await git(host, "config", "user.name", "Graph Test");
  await git(host, "config", "user.email", "graph@example.invalid");
  await write(host, "base.txt", "base\n");
  await git(host, "add", "-A");
  await git(host, "commit", "-qm", "initial");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const refExists = async (dir: string, ref: string) => {
  try { await git(dir, "rev-parse", "--verify", ref); return true; } catch { return false; }
};

describe("ensureGraphBranch", () => {
  it("creates a child graph branch at the accepted source tip and rejects malformed shas", async () => {
    const accepted = await head(host);
    const created = await ensureGraphBranchAt({ hostRepo: host, graph: "child", sha: accepted });
    expect(created).toEqual({ ok: true, branch: "gv/child/main" });
    expect(await head(host, "gv/child/main")).toBe(accepted);
    expect(await ensureGraphBranchAt({ hostRepo: host, graph: "bad", sha: "not-a-sha" })).toMatchObject({ ok: false });
  });

  it("creates gv/<graph> from HEAD and reports clean status", async () => {
    const beforeHead = await head(host);
    const result = await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result).toMatchObject({ branch: "gv/demo/main", head: beforeHead, created: true, dirty: false });
    expect(await head(host, "gv/demo/main")).toBe(beforeHead);
    expect((await git(host, "rev-parse", "HEAD")).stdout.trim()).toBe(beforeHead);
  });

  it("reports dirty changes but leaves the user's checkout completely untouched", async () => {
    await write(host, "base.txt", "user edit\n");
    await write(host, "untracked.txt", "mine\n");
    const status = (await git(host, "status", "--porcelain")).stdout;
    const result = await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dirty).toBe(true);
    expect(result.created).toBe(true);
    expect((await git(host, "status", "--porcelain")).stdout).toBe(status);
    expect(await read(host, "untracked.txt")).toBe("mine\n");
    expect(await read(host, "base.txt")).toBe("user edit\n");
    // The dirty edit is not part of the graph branch.
    expect(await read(host, "base.txt")).not.toBe(await (async () => {
      const sha = await head(host, "gv/demo/main");
      return (await git(host, "show", `${sha}:base.txt`)).stdout;
    })());
  });

  it("reuses an existing graph branch", async () => {
    const first = await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    expect(first.ok).toBe(true);
    const second = await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.created).toBe(false);
  });

  it("treats losing a branch-create race as success", async () => {
    // Reproduces two Run starts: both see no branch, one creates it first. The loser's
    // `git branch` fails with "already exists", which must not fail the run.
    let raced = false;
    const racingRunner: GitRunner = async (args, cwd, env, opts) => {
      if (!raced && args[0] === "branch") {
        raced = true;
        expect(await systemGitRunner(args, cwd, env, opts)).toMatchObject({ ok: true });
        return { ok: false, code: 128, stdout: "", stderr: `fatal: a branch named '${args[1]}' already exists` };
      }
      return systemGitRunner(args, cwd, env, opts);
    };
    const result = await ensureGraphBranch({ hostRepo: host, graph: "demo", runner: racingRunner });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.created).toBe(false);
    expect(result.head).toBe(await head(host));
  });

  it("refuses a lost branch-create race when the winner started from a different base", async () => {
    const first = await head(host);
    await write(host, "base.txt", "second\n");
    await git(host, "add", "-A");
    await git(host, "commit", "-qm", "second");
    const second = await head(host);
    // The other starter creates gv/demo/main at HEAD (second); we asked for first.
    let raced = false;
    const racingRunner: GitRunner = async (args, cwd, env, opts) => {
      if (!raced && args[0] === "branch") {
        raced = true;
        expect(await systemGitRunner(["branch", args[1]!, second], cwd, env, opts)).toMatchObject({ ok: true });
        return { ok: false, code: 128, stdout: "", stderr: `fatal: a branch named '${args[1]}' already exists` };
      }
      return systemGitRunner(args, cwd, env, opts);
    };
    const result = await ensureGraphBranch({
      hostRepo: host, graph: "demo", runner: racingRunner,
      base: { sha: first, label: "earlier commit" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("already exists at");
  });

  it("fails clearly for a non-git directory", async () => {
    const plain = join(root, "plain");
    await mkdir(plain, { recursive: true });
    const result = await ensureGraphBranch({ hostRepo: plain, graph: "demo" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/git init/);
  });

  it("fails clearly for an unborn HEAD", async () => {
    const empty = join(root, "empty");
    await mkdir(empty, { recursive: true });
    await git(empty, "init", "-q");
    const result = await ensureGraphBranch({ hostRepo: empty, graph: "demo" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/no commits/);
  });
});


const graph = "gv/demo/main";
const lane = (name: string) => ({ hostRepo: host, laneDir: join(root, name), branch: `gv/demo/l/${name}`, from: "main", runner: systemGitRunner });
async function publish(name: string, path: string, content: string) {
  const options = lane(name);
  expect(await attachLaneClone(options)).toEqual({ ok: true });
  await write(options.laneDir, path, content);
  const commit = await commitAll({ ...options, message: name });
  expect(commit).toMatchObject({ ok: true, changed: [path] });
  const fetched = await fetchToHost(options);
  expect(fetched).toMatchObject({ ok: true });
  return options;
}

describe("lane delivery", () => {
  it("continues on the published lane commit and never stashes uncommitted work on reattachment", async () => {
    const a = await publish("a", "a.txt", "lane work");
    const prior = await head(host, a.branch);
    await write(a.laneDir, "draft.txt", "keep me");
    expect(await attachLaneClone({ ...a, reattach: true })).toEqual({ ok: true });
    expect(await head(a.laneDir)).toBe(prior);
    expect(await read(a.laneDir, "draft.txt")).toBe("keep me");
    expect((await git(a.laneDir, "stash", "list")).stdout).toBe("");
    expect((await git(a.laneDir, "remote", "get-url", "--push", "origin")).stdout.trim()).toBe("DISABLED");
    expect(await commitAll({ ...a, message: "second commit" })).toMatchObject({ ok: true });
    expect(await fetchToHost(a)).toMatchObject({ ok: true });
    expect(await head(host, `${a.branch}^`)).toBe(prior);
  });

  it("a clean lane still publishes a commit made by the node", async () => {
    const a = lane("a");
    expect(await attachLaneClone(a)).toEqual({ ok: true });
    await write(a.laneDir, "a.txt", "node work");
    await git(a.laneDir, "add", "a.txt");
    await git(a.laneDir, "commit", "-qm", "node commit");
    const sha = await head(a.laneDir);
    expect(await commitAll({ ...a, message: "engine" })).toMatchObject({ ok: true, nothing: true });
    expect(await fetchToHost(a)).toEqual({ ok: true, sha });
  });

  it("scrubs planted lane config executors before committing", async () => {
    const a = lane("scrub");
    expect(await attachLaneClone(a)).toEqual({ ok: true });
    const pwned = join(root, "pwned");
    await write(root, "evil.cfg", `[filter "inc"]\n\tclean = touch ${pwned}\n`);
    for (const [key, value] of [
      ["filter.evil.clean", `touch ${pwned}`], ["core.sshCommand", `touch ${pwned}`],
      ["include.path", join(root, "evil.cfg")], ["credential.helper", "store"],
      ["diff.external", "evil"], ["merge.evil.driver", "evil"], ["diff.evil.textconv", "evil"],
      ["remote.origin.uploadpack", "evil"], ["core.hooksPath", "/tmp/evilhooks"],
      ["protocol.ext.allow", "always"],
    ] as const) await git(a.laneDir, "config", key, value);
    await write(a.laneDir, ".gitattributes", "*.txt filter=evil\n");
    await write(a.laneDir, "scrub.txt", "data\n");
    expect(await commitAll({ ...a, message: "scrubbed" })).toMatchObject({ ok: true });
    expect(existsSync(pwned)).toBe(false);
    const cfg = (await git(a.laneDir, "config", "--local", "--list")).stdout.toLowerCase();
    for (const gone of ["filter.evil", "sshcommand", "include.path", "credential.", "diff.external", "merge.evil", "textconv", "uploadpack", "protocol.ext"])
      expect(cfg).not.toContain(gone);
    expect(cfg).toContain("core.hookspath=/dev/null");
    expect(cfg).toContain("core.fsmonitor=false");
  });

  it("only explicit Start fresh stashes the lane", async () => {
    const a = lane("a");
    await attachLaneClone(a);
    await write(a.laneDir, "draft", "save this");
    expect(await stashLane(a.laneDir, "Start fresh", a.runner)).toMatchObject({ ok: true, sha: expect.any(String) });
    expect((await git(a.laneDir, "show", "stash@{0}^3:draft")).stdout).toBe("save this");
  });

  it("merges both lane tips, idempotently without a duplicate merge", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const a = await publish("a", "a", "A");
    const b = await publish("b", "b", "B");
    expect(await mergeIntoTarget({ hostRepo: host, head: a.branch, target: graph })).toMatchObject({ ok: true, mode: "ff" });
    expect(await mergeIntoTarget({ hostRepo: host, head: b.branch, target: graph })).toMatchObject({ ok: true, mode: "merge" });
    const merged = await head(host, graph);
    expect(await mergeIntoTarget({ hostRepo: host, head: b.branch, target: graph })).toMatchObject({ ok: true, sha: merged });
    expect((await git(host, "ls-tree", "--name-only", graph)).stdout).toBe("a\nb\nbase.txt\n");
  });

  it("leaves genuine merge conflicts in the resolver lane without touching the host checkout", async () => {
    const a = await publish("a", "base.txt", "a\n");
    const b = await publish("b", "base.txt", "b\n");
    const conflict = await mergeInLane(b.laneDir, a.branch, b.runner);
    expect(conflict).toMatchObject({ ok: false, conflicted: ["base.txt"] });
    expect(await read(b.laneDir, "base.txt")).toContain("<<<<<<<");
    expect(await read(host, "base.txt")).toBe("base\n");
    await write(b.laneDir, "base.txt", "resolved\n");
    expect(await commitAll({ ...b, message: "resolve conflict" })).toMatchObject({ ok: true });
    expect(await head(b.laneDir, "HEAD^2")).toBe(await head(host, a.branch));
  });
});

describe("lane checkpoints", () => {
  it("captures untracked files so rewind restores them instead of deleting them", async () => {
    const a = await publish("a", "a.txt", "A\n");
    // Attempt-start state: an untracked file, a nested untracked file, a tracked
    // modification, and a tracked deletion — none of it committed.
    await write(a.laneDir, "untracked.txt", "keep me\n");
    await write(a.laneDir, "nested/dir/deep.txt", "deep\n");
    await write(a.laneDir, "base.txt", "modified\n");
    await rm(join(a.laneDir, "a.txt"));
    const statusBefore = (await git(a.laneDir, "status", "--porcelain")).stdout;
    const headBefore = await head(a.laneDir);

    const checkpoint = await createCheckpointCommit({ laneDir: a.laneDir, message: "graphview checkpoint: a attempt 1 start" });
    expect(checkpoint.ok).toBe(true);
    if (!checkpoint.ok) return;
    expect(checkpoint.sha).not.toBe(headBefore);
    // The checkpoint tree is a faithful snapshot, untracked files included.
    expect((await git(a.laneDir, "show", `${checkpoint.sha}:untracked.txt`)).stdout).toBe("keep me\n");
    expect((await git(a.laneDir, "show", `${checkpoint.sha}:nested/dir/deep.txt`)).stdout).toBe("deep\n");
    expect((await git(a.laneDir, "show", `${checkpoint.sha}:base.txt`)).stdout).toBe("modified\n");
    await expect(git(a.laneDir, "show", `${checkpoint.sha}:a.txt`)).rejects.toThrow();
    // Creating the checkpoint touched neither the real index/worktree nor HEAD,
    // and left no temporary index behind.
    expect((await git(a.laneDir, "status", "--porcelain")).stdout).toBe(statusBefore);
    expect(await head(a.laneDir)).toBe(headBefore);
    const gitDir = (await git(a.laneDir, "rev-parse", "--absolute-git-dir")).stdout.trim();
    expect((await readdir(gitDir)).filter((f) => f.startsWith("graphview-checkpoint-index"))).toEqual([]);

    // The attempt then overwrites, deletes and adds files.
    await write(a.laneDir, "untracked.txt", "overwritten by attempt\n");
    await rm(join(a.laneDir, "nested/dir/deep.txt"));
    await write(a.laneDir, "a.txt", "resurrected by attempt\n");
    await write(a.laneDir, "base.txt", "attempt edit\n");
    await write(a.laneDir, "junk.txt", "attempt junk\n");

    expect(await rewindLane({ laneDir: a.laneDir, sha: checkpoint.sha })).toEqual({ ok: true, sha: checkpoint.sha });
    // Pre-attempt untracked work is restored, not deleted; attempt work is gone.
    expect(await read(a.laneDir, "untracked.txt")).toBe("keep me\n");
    expect(await read(a.laneDir, "nested/dir/deep.txt")).toBe("deep\n");
    expect(await read(a.laneDir, "base.txt")).toBe("modified\n");
    expect(existsSync(join(a.laneDir, "a.txt"))).toBe(false);
    expect(existsSync(join(a.laneDir, "junk.txt"))).toBe(false);
  });

  it("keeps ignored files out of the checkpoint and lets them survive rewind; clean tree records HEAD", async () => {
    const a = lane("a");
    expect(await attachLaneClone(a)).toEqual({ ok: true });
    const clean = await createCheckpointCommit({ laneDir: a.laneDir, message: "graphview checkpoint: a attempt 1 start" });
    expect(clean).toEqual({ ok: true, sha: await head(a.laneDir) });

    await write(a.laneDir, ".gitignore", "ignored-dir/\n");
    await write(a.laneDir, "ignored-dir/keep.txt", "keep\n");
    const checkpoint = await createCheckpointCommit({ laneDir: a.laneDir, message: "graphview checkpoint: a attempt 1 start" });
    expect(checkpoint.ok).toBe(true);
    if (!checkpoint.ok) return;
    await expect(git(a.laneDir, "show", `${checkpoint.sha}:ignored-dir/keep.txt`)).rejects.toThrow();
    expect(await rewindLane({ laneDir: a.laneDir, sha: checkpoint.sha })).toMatchObject({ ok: true });
    expect(await read(a.laneDir, "ignored-dir/keep.txt")).toBe("keep\n");
  });
});

describe("checked-out target protection", () => {
  it("fast-forwards a clean checkout via Git, including a linked worktree", async () => {
    const a = await publish("a", "a.txt", "A");
    await git(host, "branch", "base");
    const linked = join(root, "linked");
    await git(host, "worktree", "add", linked, "base");
    expect(await mergeIntoTarget({ hostRepo: host, head: a.branch, target: "base" })).toMatchObject({ ok: true });
    expect(await read(linked, "a.txt")).toBe("A");
    expect((await git(linked, "status", "--porcelain")).stdout).toBe("");
    expect(await head(host)).not.toBe(await head(linked));
  });

  it("does not move a dirty checkout's ref or overwrite user edits", async () => {
    const a = await publish("a", "base.txt", "graph edited");
    const before = await head(host);
    await write(host, "base.txt", "user edited");
    expect(await mergeIntoTarget({ hostRepo: host, head: a.branch, target: "main" })).toMatchObject({ ok: false, error: expect.stringContaining("left intact") });
    expect(await head(host)).toBe(before);
    expect(await read(host, "base.txt")).toBe("user edited");
  });

  it("never deletes a graph branch checked out in a user's worktree", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const linked = join(root, "linked");
    await git(host, "worktree", "add", linked, graph);
    expect(await deleteGraphBranches({ hostRepo: host, graph: "demo" })).toMatchObject({ ok: false });
    expect(await head(linked)).toBe(await head(host, graph));
  });
});

describe("preserved run refs", () => {
  it("survives deleteGraphBranches, lists per graph, and prunes on demand", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const sha = await head(host);
    expect(await preserveRef({ hostRepo: host, graph: "demo", runId: "run-1", node: "a", sha })).toEqual({ ok: true, ref: "refs/graphview/runs/demo/run-1/a" });
    expect(await preserveRef({ hostRepo: host, graph: "other", runId: "run-2", node: "b", sha })).toMatchObject({ ok: true });
    expect(await deleteGraphBranches({ hostRepo: host, graph: "demo" })).toMatchObject({ ok: true });
    expect(await head(host, "refs/graphview/runs/demo/run-1/a")).toBe(sha);
    expect((await listRunRefs(host, "demo")).map((r) => [r.runId, r.node])).toEqual([["run-1", "a"]]);
    expect(await pruneRunRefs({ hostRepo: host, graph: "demo" })).toMatchObject({ ok: true, deleted: ["refs/graphview/runs/demo/run-1/a"] });
    expect(await refExists(host, "refs/graphview/runs/demo/run-1/a")).toBe(false);
    // Another graph's refs are untouched by the prune.
    expect(await refExists(host, "refs/graphview/runs/other/run-2/b")).toBe(true);
  });

  it("rejects a malformed sha and never creates a ref from it", async () => {
    expect(await preserveRef({ hostRepo: host, graph: "demo", runId: "run-1", node: "a", sha: "not-a-sha" })).toMatchObject({ ok: false });
    expect(await preserveRef({ hostRepo: host, graph: "demo", runId: "run-1", node: "a", sha: "abc123" })).toMatchObject({ ok: false });
    expect(await listRunRefs(host, "demo")).toEqual([]);
  });

  it("is idempotent: preserving the same node again moves its ref", async () => {
    const first = await head(host);
    await write(host, "base.txt", "second\n");
    await git(host, "commit", "-qam", "second");
    const second = await head(host);
    await preserveRef({ hostRepo: host, graph: "demo", runId: "run-1", node: "a", sha: first });
    await preserveRef({ hostRepo: host, graph: "demo", runId: "run-1", node: "a", sha: second });
    expect(await head(host, "refs/graphview/runs/demo/run-1/a")).toBe(second);
  });
});
