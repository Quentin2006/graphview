import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  commitAll,
  createForkBranch,
  createLaneClone,
  deleteGraphBranches,
  ensureGraphBranch,
  fetchToHost,
  mergeForkBranches,
  mergeIntoTarget,
  mergeWithCheckout,
  startNodeBranch,
  systemGitRunner,
  type CheckoutRecovery,
} from "./gitflow.ts";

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

describe("lane clones and node branches", () => {
  it("clones with the host as origin, disables push and starts node branches from target", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const lane = join(root, "lanes", "lane-a");
    const clone = await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main" });
    expect(clone.ok).toBe(true);
    expect((await git(lane, "remote", "get-url", "origin")).stdout.trim()).toBe(host);
    expect((await git(lane, "remote", "get-url", "--push", "origin")).stdout.trim()).toBe("DISABLED");
    await expect(git(lane, "push", "origin", "HEAD:refs/heads/nope")).rejects.toThrow();

    const started = await startNodeBranch({
      hostRepo: host, laneDir: lane, graph: "demo", node: "a", target: "gv/demo/main",
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    expect(started.branch).toBe("gv/demo/n/a");
    expect(started.base).toBe(await head(host, "gv/demo/main"));
    expect((await git(lane, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim()).toBe("gv/demo/n/a");
  });

  it("starts from an updated target when a previous node has merged", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneA = join(root, "lane-a");
    const laneB = join(root, "lane-b");
    expect((await createLaneClone({ hostRepo: host, laneDir: laneA, branch: "gv/demo/main" })).ok).toBe(true);
    let started = await startNodeBranch({ hostRepo: host, laneDir: laneA, graph: "demo", node: "a", target: "gv/demo/main" });
    expect(started.ok).toBe(true);
    await write(laneA, "a.txt", "from a\n");
    const committed = await commitAll({ laneDir: laneA, message: "A done" });
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(committed.changed).toEqual(["a.txt"]);
    expect(committed.nothing).toBe(false);
    expect((await fetchToHost({ hostRepo: host, laneDir: laneA, branch: "gv/demo/n/a" })).ok).toBe(true);
    const merged = await mergeIntoTarget({ hostRepo: host, head: committed.sha, target: "gv/demo/main" });
    expect(merged).toMatchObject({ ok: true, mode: "ff" });

    expect((await createLaneClone({ hostRepo: host, laneDir: laneB, branch: "gv/demo/main" })).ok).toBe(true);
    started = await startNodeBranch({ hostRepo: host, laneDir: laneB, graph: "demo", node: "b", target: "gv/demo/main" });
    expect(started.ok).toBe(true);
    if (started.ok) expect(started.base).toBe(await head(host, "gv/demo/main"));
    expect(await read(laneB, "a.txt")).toBe("from a\n");
  });

  it("idempotently re-clones an existing clean lane", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const lane = join(root, "lane-a");
    const options = { hostRepo: host, laneDir: lane, branch: "gv/demo/main" };
    expect((await createLaneClone(options)).ok).toBe(true);
    expect((await createLaneClone(options)).ok).toBe(true);
    expect((await git(lane, "remote", "get-url", "origin")).stdout.trim()).toBe(host);
  });

  it("stashes tracked and untracked lane leftovers before resetting to the updated target", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const lane = join(root, "lane-a");
    const options = { hostRepo: host, laneDir: lane, branch: "gv/demo/main" };
    expect(await createLaneClone(options)).toMatchObject({ ok: true });
    await git(lane, "config", "--unset", "user.name");
    await git(lane, "config", "--unset", "user.email");
    await write(lane, "base.txt", "local edit\n");
    await write(lane, "wip.txt", "do not lose me\n");
    expect(await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: "a", target: options.branch }))
      .toMatchObject({ ok: false, error: expect.stringContaining("uncommitted changes") });
    await git(host, "switch", "-q", options.branch);
    await write(host, "updated.txt", "from target\n");
    await git(host, "add", "updated.txt");
    await git(host, "commit", "-qm", "update target");
    await git(host, "switch", "-q", "main");

    expect(await createLaneClone(options)).toMatchObject({ ok: true });
    expect(await head(lane)).toBe(await head(host, options.branch));
    expect(await read(lane, "updated.txt")).toBe("from target\n");
    expect(await read(lane, "base.txt")).toBe("base\n");
    expect((await git(lane, "status", "--porcelain")).stdout).toBe("");
    expect((await git(lane, "stash", "list")).stdout).toContain("graphview leftovers");
    expect((await git(lane, "show", "-s", "--format=%an <%ae>", "stash@{0}")).stdout.trim()).toBe("Graph Test <graph@example.invalid>");
    await git(lane, "stash", "pop");
    expect(await read(lane, "base.txt")).toBe("local edit\n");
    expect(await read(lane, "wip.txt")).toBe("do not lose me\n");
  });

  it("keeps a dirty lane intact when the stash fails and includes the git error", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneDir = join(root, "lane-a");
    const opts = { hostRepo: host, laneDir, branch: "gv/demo/main" };
    expect(await createLaneClone(opts)).toMatchObject({ ok: true });
    await write(laneDir, "base.txt", "local edit\n");
    const result = await createLaneClone({
      ...opts, runner: (args, cwd, env) => args[0] === "stash"
        ? Promise.resolve({ ok: false, code: 1, stdout: "", stderr: "cannot lock stash" })
        : systemGitRunner(args, cwd, env),
    });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("cannot lock stash") });
    expect(await read(laneDir, "base.txt")).toBe("local edit\n");
  });

  it("stashes untracked-only leftovers even when the lane hides untracked files", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneDir = join(root, "lane-a");
    const opts = { hostRepo: host, laneDir, branch: "gv/demo/main" };
    expect(await createLaneClone(opts)).toMatchObject({ ok: true });
    await git(laneDir, "config", "status.showUntrackedFiles", "no");
    await write(laneDir, "mine.txt", "untracked lane work\n");
    expect((await git(laneDir, "status", "--porcelain")).stdout).toBe("");
    expect(await createLaneClone(opts)).toMatchObject({ ok: true });
    await expect(read(laneDir, "mine.txt")).rejects.toMatchObject({ code: "ENOENT" });
    await git(laneDir, "stash", "pop");
    expect(await read(laneDir, "mine.txt")).toBe("untracked lane work\n");
  });
});

describe("milestone checkout update", () => {
  async function incoming(path = "graph.txt") {
    await git(host, "switch", "-qc", "incoming");
    await write(host, path, "graph change\n");
    await git(host, "add", path);
    await git(host, "commit", "-qm", "graph change");
    await git(host, "switch", "-q", "main");
    return head(host, "incoming");
  }
  const merge = () => mergeIntoTarget({ hostRepo: host, head: "incoming", target: "main" });
  const apply = () => mergeWithCheckout({ hostRepo: host, target: "main", merge });
  const status = async () => (await git(host, "status", "--porcelain")).stdout;
  const stashes = async () => (await git(host, "stash", "list")).stdout;

  it.each([
    { dirty: false, subdir: false },
    { dirty: true, subdir: false },
    { dirty: true, subdir: true },
  ])("leaves untracked graph state in place while merging ($dirty, nested project: $subdir)", async ({ dirty, subdir }) => {
    const sha = await incoming();
    const project = subdir ? join(host, "project") : host;
    const graph = ".graph/demo/graph.json";
    await write(project, graph, '{"name":"demo"}\n');
    if (dirty) await write(host, "base.txt", "user edit\n");
    const result = await mergeWithCheckout({
      hostRepo: project, target: "main", merge: async () => {
        expect(await read(project, graph)).toBe('{"name":"demo"}\n');
        expect(await read(host, "base.txt")).toBe("base\n");
        if (dirty) {
          expect(await stashes()).toContain("graphview milestone");
          expect((await git(host, "stash", "show", "--include-untracked", "--name-only")).stdout.trim()).toBe("base.txt");
        } else {
          expect(await stashes()).toBe("");
        }
        const merged = await merge();
        expect(await read(project, graph)).toBe('{"name":"demo"}\n');
        return merged;
      },
    });
    expect(result).toMatchObject({ ok: true, sha });
    expect(await read(project, graph)).toBe('{"name":"demo"}\n');
    expect(await read(host, "base.txt")).toBe(dirty ? "user edit\n" : "base\n");
    expect(await stashes()).toBe("");
  });

  it("refreshes a clean checked-out base in place", async () => {
    const sha = await incoming("base.txt");
    expect(await apply()).toMatchObject({ ok: true, sha });
    expect(await read(host, "base.txt")).toBe("graph change\n");
    expect(await status()).toBe("");
    expect(await stashes()).toBe("");
  });

  it.each([false, true])("refreshes the base without touching a modified tracked graph (staged and changed upstream: %s)", async (staged) => {
    const graph = ".graph/demo/graph.json";
    await write(host, graph, '{"name":"demo"}\n');
    await git(host, "add", graph);
    await git(host, "commit", "-qm", "track a graph");
    let sha = await incoming();
    if (staged) {
      await git(host, "switch", "-q", "incoming");
      await write(host, graph, '{"name":"incoming"}\n');
      await git(host, "commit", "-qam", "change tracked graph upstream");
      sha = await head(host);
      await git(host, "switch", "-q", "main");
      await write(host, graph, '{"name":"staged"}\n');
      await write(host, "base.txt", "staged user edit\n");
      await git(host, "add", graph, "base.txt");
    }
    await write(host, graph, '{"name":"demo","edited":true}\n');
    await write(host, "base.txt", "user edit\n");
    expect(await apply()).toMatchObject({ ok: true, sha, warning: undefined });
    expect(await read(host, "graph.txt")).toBe("graph change\n");
    expect(await read(host, "base.txt")).toBe("user edit\n");
    expect(await read(host, graph)).toBe('{"name":"demo","edited":true}\n');
    expect(await status()).toContain(`${staged ? "MM" : " M"} ${graph}`);
    expect((await git(host, "show", `:${graph}`)).stdout).toBe(staged ? '{"name":"staged"}\n' : '{"name":"demo"}\n');
    expect((await git(host, "show", ":base.txt")).stdout).toBe(staged ? "staged user edit\n" : "base\n");
    expect(await stashes()).toBe("");
  });

  it("restores staged, unstaged and untracked changes without touching older stashes", async () => {
    const sha = await incoming();
    await write(host, "old.txt", "older stash\n");
    await git(host, "stash", "push", "-u", "-m", "older stash");
    const beforeStashes = await stashes();
    await write(host, "base.txt", "staged\n");
    await git(host, "add", "base.txt");
    await write(host, "base.txt", "unstaged\n");
    await write(host, "mine.txt", "untracked\n");
    const beforeStatus = await status();
    expect(await apply()).toMatchObject({ ok: true, sha });
    expect(await read(host, "graph.txt")).toBe("graph change\n");
    expect(await read(host, "base.txt")).toBe("unstaged\n");
    expect((await git(host, "show", ":base.txt")).stdout).toBe("staged\n");
    expect(await read(host, "mine.txt")).toBe("untracked\n");
    expect(await status()).toBe(beforeStatus);
    expect(await stashes()).toBe(beforeStashes);
  });

  it("keeps and names the stash if the user edit conflicts with the merged base", async () => {
    const sha = await incoming("base.txt");
    await write(host, "base.txt", "user edit\n");
    const result = await apply();
    expect(result).toMatchObject({ ok: true, sha, warning: expect.stringContaining('stash@{0} ("graphview milestone main"') });
    expect(await head(host)).toBe(sha);
    expect(await status()).toContain("UU base.txt");
    expect((await git(host, "show", "stash@{0}:base.txt")).stdout).toBe("user edit\n");
  });

  it("pops the stash back if the merge fails", async () => {
    await incoming("base.txt");
    await write(host, "base.txt", "different committed change\n");
    await git(host, "commit", "-qam", "base change");
    const sha = await head(host);
    await write(host, "base.txt", "wip\n");
    await write(host, "mine.txt", "untracked\n");
    const before = await status();
    expect(await apply()).toMatchObject({ ok: false, conflicted: expect.arrayContaining(["base.txt"]) });
    expect(await head(host)).toBe(sha);
    expect(await read(host, "base.txt")).toBe("wip\n");
    expect(await read(host, "mine.txt")).toBe("untracked\n");
    expect(await status()).toBe(before);
    expect(await stashes()).toBe("");
  });

  it("does not hard-reset over an ignored file that is newly tracked by the merge", async () => {
    const sha = await incoming("graph.txt");
    await write(host, ".git/info/exclude", "graph.txt\n");
    await write(host, "graph.txt", "ignored local file\n");
    expect(await status()).toBe("");
    expect(await apply()).toMatchObject({ ok: true, sha, warning: expect.stringContaining("ignored files would be overwritten at graph.txt") });
    expect(await read(host, "graph.txt")).toBe("ignored local file\n");
  });

  it("reports the exact stash on replay after the merge already moved the ref", async () => {
    const sha = await incoming("base.txt");
    const before = await head(host);
    await write(host, "mine.txt", "user work before interruption\n");
    const label = "graphview milestone demo/m pre-merge fixture";
    const checkpoint = await new Promise<CheckoutRecovery>((ready, reject) => {
      let saved: CheckoutRecovery;
      // Stop the first execution at the merge boundary, as if its process died.
      void mergeWithCheckout({
        hostRepo: host, target: "main", stashLabel: label,
        saveRecovery: async (recovery) => { saved = JSON.parse(JSON.stringify(recovery)); },
        merge: () => { ready(saved); return new Promise(() => {}); },
      }).then(reject, reject);
    });
    expect(checkpoint).toEqual({ before, label });
    expect(await stashes()).toContain(label);
    expect(await merge()).toMatchObject({ ok: true, sha });
    const result = await mergeWithCheckout({ hostRepo: host, target: "main", merge, recovery: checkpoint });
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`stash@{0} ("${label}"`) });
    expect(await head(host)).toBe(sha);
    expect(await read(host, "base.txt")).toBe("base\n");
    expect((await git(host, "show", "stash@{0}^3:mine.txt")).stdout).toBe("user work before interruption\n");
    const recovered = await mergeWithCheckout({
      hostRepo: host, target: "main", recovery: checkpoint,
      confirmMerged: async (current) => current === sha,
      merge: async () => { throw new Error("recovery must not repeat the merge"); },
    });
    expect(recovered).toMatchObject({ ok: true, sha, warning: undefined });
    expect(await read(host, "base.txt")).toBe("graph change\n");
    expect(await read(host, "mine.txt")).toBe("user work before interruption\n");
    expect(await stashes()).toBe("");
  });

  it("refuses to overwrite a tracked edit made just as the worktree refresh runs", async () => {
    const sha = await incoming("base.txt");
    await write(host, "mine.txt", "saved in stash\n");
    const result = await mergeWithCheckout({
      hostRepo: host, target: "main", merge,
      runner: async (args, cwd, env) => {
        if (args[0] === "read-tree" || args[0] === "reset") await write(host, "base.txt", "late user edit\n");
        return systemGitRunner(args, cwd, env);
      },
    });
    expect(result).toMatchObject({ ok: true, sha, warning: expect.stringMatching(/base\.txt.*not uptodate[\s\S]*graphview milestone/) });
    expect(await head(host)).toBe(sha);
    expect(await read(host, "base.txt")).toBe("late user edit\n");
    expect((await git(host, "show", "stash@{0}^3:mine.txt")).stdout).toBe("saved in stash\n");
  });

  it.each(["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"])("does nothing while %s is in progress", async (marker) => {
    const sha = await incoming("base.txt");
    const before = await head(host);
    await write(host, "base.txt", "user edit\n");
    if (marker.startsWith("rebase-")) await mkdir(join(host, ".git", marker));
    else await write(host, `.git/${marker}`, `${sha}\n`);
    expect(await apply()).toMatchObject({ ok: false, error: expect.stringContaining(`in progress (${marker})`) });
    expect(await head(host)).toBe(before);
    expect(await read(host, "base.txt")).toBe("user edit\n");
    expect(await stashes()).toBe("");
  });

  it.each([["-c", "other"], ["--detach"]])("leaves a different checkout untouched (%j)", async (...checkout) => {
    const sha = await incoming("base.txt");
    await git(host, "switch", ...checkout);
    const beforeHead = await head(host);
    await write(host, "base.txt", "user edit\n");
    await write(host, "mine.txt", "untracked\n");
    const beforeStatus = await status();
    expect(await apply()).toMatchObject({ ok: true, sha });
    expect(await head(host, "main")).toBe(sha);
    expect(await head(host)).toBe(beforeHead);
    expect(await read(host, "base.txt")).toBe("user edit\n");
    expect(await read(host, "mine.txt")).toBe("untracked\n");
    expect(await status()).toBe(beforeStatus);
    expect(await stashes()).toBe("");
  });
});

describe("commitAll", () => {
  it("uses the host user's identity and reports no changes as nothing", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const lane = join(root, "lane-a");
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main" });
    await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: "a", target: "gv/demo/main" });

    const empty = await commitAll({ laneDir: lane, message: "no changes" });
    expect(empty).toMatchObject({ ok: true, nothing: true, changed: [] });

    await write(lane, "new.txt", "hello\n");
    const committed = await commitAll({ laneDir: lane, message: "Node A" });
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    const author = (await git(lane, "show", "-s", "--format=%an <%ae>", committed.sha)).stdout.trim();
    expect(author).toBe("Graph Test <graph@example.invalid>");
    const subject = (await git(lane, "show", "-s", "--format=%s", committed.sha)).stdout.trim();
    expect(subject).toBe("Node A");
  });

  it("fails clearly when git identity is missing", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const lane = join(root, "lane-a");
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main" });
    await git(lane, "config", "--unset", "user.name");
    await git(lane, "config", "--unset", "user.email");
    const result = await commitAll({ laneDir: lane, message: "should fail" });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/identity/);
  });
});

async function commitIntoLane(lane: string, graph: string, node: string, file: string, text: string) {
  await createLaneClone({ hostRepo: host, laneDir: lane, branch: `gv/${graph}/main` });
  await startNodeBranch({ hostRepo: host, laneDir: lane, graph, node, target: `gv/${graph}/main` });
  await write(lane, file, text);
  const committed = await commitAll({ laneDir: lane, message: `${node} output` });
  if (!committed.ok) throw new Error(committed.error);
  const fetched = await fetchToHost({ hostRepo: host, laneDir: lane, branch: `gv/${graph}/n/${node}` });
  if (!fetched.ok) throw new Error(fetched.error);
  return { sha: committed.sha, fetched: fetched.sha };
}

it("fails a lane fetch atomically when the local node branch is stale and cannot fast-forward", async () => {
  await ensureGraphBranch({ hostRepo: host, graph: "demo" });
  const laneDir = join(root, "lane-a");
  const branch = "gv/demo/n/a";
  expect(await createLaneClone({ hostRepo: host, laneDir, branch: "gv/demo/main" })).toMatchObject({ ok: true });
  expect(await startNodeBranch({ hostRepo: host, laneDir, graph: "demo", node: "a", target: "gv/demo/main" })).toMatchObject({ ok: true });
  const initial = await head(host);
  await git(host, "update-ref", `refs/graphview/${branch}`, initial);
  await git(host, "switch", "-qc", branch);
  await write(host, "local.txt", "local branch edit\n");
  await git(host, "add", "local.txt");
  await git(host, "commit", "-qm", "local commit");
  const local = await head(host);
  await git(host, "switch", "-q", "main");
  await write(laneDir, "lane.txt", "lane edit\n");
  expect(await commitAll({ laneDir, message: "lane commit" })).toMatchObject({ ok: true });
  expect(await fetchToHost({ hostRepo: host, laneDir, branch })).toMatchObject({
    ok: false, error: expect.stringContaining("non-fast-forward"),
  });
  expect(await head(host, `refs/heads/${branch}`)).toBe(local);
  expect(await head(host, `refs/graphview/${branch}`)).toBe(initial);
});

describe("mergeIntoTarget", () => {
  it("fast-forwards when the target is an ancestor", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const lane = join(root, "lane-a");
    const { sha } = await commitIntoLane(lane, "demo", "a", "a.txt", "a\n");
    const result = await mergeIntoTarget({ hostRepo: host, head: sha, target: "gv/demo/main" });
    expect(result).toEqual({ ok: true, mode: "ff", sha });
    expect(await head(host, "gv/demo/main")).toBe(sha);
  });

  it("creates a merge commit for two lanes in either order", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneA = join(root, "lane-a");
    const laneB = join(root, "lane-b");
    const a = await commitIntoLane(laneA, "demo", "a", "a.txt", "a\n");
    const b = await commitIntoLane(laneB, "demo", "b", "b.txt", "b\n");

    const first = await mergeIntoTarget({ hostRepo: host, head: a.sha, target: "gv/demo/main" });
    expect(first).toMatchObject({ ok: true, mode: "ff" });
    const second = await mergeIntoTarget({ hostRepo: host, head: b.sha, target: "gv/demo/main" });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.mode).toBe("merge");
    const parents = (await git(host, "show", "-s", "--format=%P", second.sha)).stdout.trim().split(" ");
    expect(parents).toHaveLength(2);
    expect(parents).toContain(b.sha);
    expect((await git(host, "show", `${second.ok ? second.sha : "HEAD"}:a.txt`)).stdout).toBe("a\n");
    // The user's checkout is not checked out onto gv/demo/main.
    expect((await git(host, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim()).toBe("main");
  });

  it("merges the same two lanes in the opposite order", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneA = join(root, "lane-a");
    const laneB = join(root, "lane-b");
    const a = await commitIntoLane(laneA, "demo", "a", "a.txt", "a\n");
    const b = await commitIntoLane(laneB, "demo", "b", "b.txt", "b\n");
    expect((await mergeIntoTarget({ hostRepo: host, head: b.sha, target: "gv/demo/main" })).ok).toBe(true);
    const second = await mergeIntoTarget({ hostRepo: host, head: a.sha, target: "gv/demo/main" });
    expect(second.ok).toBe(true);
    if (second.ok) expect(second.mode).toBe("merge");
    expect(await head(host, "gv/demo/main")).toBe(second.ok ? second.sha : "");
  });

  it("reports conflicted paths and records a pending merge without touching the checkout", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneA = join(root, "lane-a");
    const laneB = join(root, "lane-b");
    const a = await commitIntoLane(laneA, "demo", "a", "shared.txt", "from A\n");
    await createLaneClone({ hostRepo: host, laneDir: laneB, branch: "gv/demo/main" });
    await startNodeBranch({ hostRepo: host, laneDir: laneB, graph: "demo", node: "b", target: "gv/demo/main" });
    // B started before A merged, so both change the same line from the same base.
    await write(laneB, "shared.txt", "from B\n");
    const committed = await commitAll({ laneDir: laneB, message: "B output" });
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    await fetchToHost({ hostRepo: host, laneDir: laneB, branch: "gv/demo/n/b" });
    await mergeIntoTarget({ hostRepo: host, head: a.sha, target: "gv/demo/main" });

    const before = await head(host, "main");
    const result = await mergeIntoTarget({ hostRepo: host, head: committed.sha, target: "gv/demo/main" });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.conflicted).toContain("shared.txt");
    expect(await refExists(host, "refs/graphview/pending/gv/demo/main")).toBe(true);
    expect(await head(host, "main")).toBe(before);
    expect((await git(host, "status", "--porcelain")).stdout.trim().split("\n").filter(Boolean)).toHaveLength(0);
  });

  it("clears the pending ref after a resumed merge commit (not MERGE_HEAD)", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneA = join(root, "lane-a");
    const laneB = join(root, "lane-b");
    const a = await commitIntoLane(laneA, "demo", "a", "shared.txt", "from A\n");
    await createLaneClone({ hostRepo: host, laneDir: laneB, branch: "gv/demo/main" });
    await startNodeBranch({ hostRepo: host, laneDir: laneB, graph: "demo", node: "b", target: "gv/demo/main" });
    await write(laneB, "shared.txt", "from B\n");
    const b = await commitAll({ laneDir: laneB, message: "B output" });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    await fetchToHost({ hostRepo: host, laneDir: laneB, branch: "gv/demo/n/b" });
    await mergeIntoTarget({ hostRepo: host, head: a.sha, target: "gv/demo/main" });
    expect((await mergeIntoTarget({ hostRepo: host, head: b.sha, target: "gv/demo/main" })).ok).toBe(false);
    // Move the target back so the resume cannot fast-forward: it must build a merge commit.
    await git(host, "update-ref", "refs/heads/gv/demo/main", a.sha);
    // Resolve the file in the node branch without making the target an ancestor: the resume
    // must build a real merge commit instead of fast-forwarding.
    await write(laneB, "shared.txt", "from A\n");
    await commitAll({ laneDir: laneB, message: "resolved content" });
    const fetched = await fetchToHost({ hostRepo: host, laneDir: laneB, branch: "gv/demo/n/b" });
    expect(fetched.ok).toBe(true);
    const retry = await mergeIntoTarget({ hostRepo: host, head: fetched.ok ? fetched.sha : "", target: "gv/demo/main" });
    expect(retry.ok).toBe(true);
    expect(await refExists(host, "refs/graphview/pending/gv/demo/main")).toBe(false);
  });

  it("resumes a pending merge once the head has integrated the target", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneA = join(root, "lane-a");
    const laneB = join(root, "lane-b");
    const a = await commitIntoLane(laneA, "demo", "a", "shared.txt", "from A\n");
    await createLaneClone({ hostRepo: host, laneDir: laneB, branch: "gv/demo/main" });
    await startNodeBranch({ hostRepo: host, laneDir: laneB, graph: "demo", node: "b", target: "gv/demo/main" });
    await write(laneB, "shared.txt", "from B\n");
    const b = await commitAll({ laneDir: laneB, message: "B output" });
    expect(b.ok).toBe(true);
    if (!b.ok) return;
    await fetchToHost({ hostRepo: host, laneDir: laneB, branch: "gv/demo/n/b" });
    await mergeIntoTarget({ hostRepo: host, head: a.sha, target: "gv/demo/main" });
    const conflict = await mergeIntoTarget({ hostRepo: host, head: b.sha, target: "gv/demo/main" });
    expect(conflict.ok).toBe(false);

    // The resolver merges the target into the node branch in its own lane.
    await git(laneB, "fetch", host, "gv/demo/main");
    await git(laneB, "merge", "-X", "ours", "FETCH_HEAD", "-m", "resolve");
    const resolved = await commitAll({ laneDir: laneB, message: "resolve conflicts" });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    const fetched = await fetchToHost({ hostRepo: host, laneDir: laneB, branch: "gv/demo/n/b" });
    expect(fetched.ok).toBe(true);
    const retry = await mergeIntoTarget({ hostRepo: host, head: fetched.ok ? fetched.sha : "", target: "gv/demo/main" });
    expect(retry.ok).toBe(true);
    expect(await refExists(host, "refs/graphview/pending/gv/demo/main")).toBe(false);
  });
});

describe("forks", () => {
  it("creates a fork branch from a given commit idempotently", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const base = await head(host, "gv/demo/main");
    const created = await createForkBranch({ hostRepo: host, graph: "demo", root: "left", from: base });
    expect(created).toEqual({ ok: true, branch: "gv/demo/f/left", sha: base });
    const again = await createForkBranch({ hostRepo: host, graph: "demo", root: "left", from: base });
    expect(again).toEqual(created);
  });

  it("merges all fork branches and stops at the first conflict", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const base = await head(host, "gv/demo/main");
    await createForkBranch({ hostRepo: host, graph: "demo", root: "left", from: base });
    await createForkBranch({ hostRepo: host, graph: "demo", root: "right", from: base });

    const lane1 = join(root, "lane-left");
    const lane2 = join(root, "lane-right");
    await createLaneClone({ hostRepo: host, laneDir: lane1, branch: "gv/demo/f/left" });
    await startNodeBranch({ hostRepo: host, laneDir: lane1, graph: "demo", node: "n1", target: "gv/demo/f/left" });
    await write(lane1, "left.txt", "left\n");
    const left = await commitAll({ laneDir: lane1, message: "left" });
    expect(left.ok).toBe(true);
    if (!left.ok) return;
    await fetchToHost({ hostRepo: host, laneDir: lane1, branch: "gv/demo/n/n1" });
    await mergeIntoTarget({ hostRepo: host, head: left.sha, target: "gv/demo/f/left" });

    await createLaneClone({ hostRepo: host, laneDir: lane2, branch: "gv/demo/f/right" });
    await startNodeBranch({ hostRepo: host, laneDir: lane2, graph: "demo", node: "n2", target: "gv/demo/f/right" });
    await write(lane2, "right.txt", "right\n");
    const right = await commitAll({ laneDir: lane2, message: "right" });
    expect(right.ok).toBe(true);
    if (!right.ok) return;
    await fetchToHost({ hostRepo: host, laneDir: lane2, branch: "gv/demo/n/n2" });
    await mergeIntoTarget({ hostRepo: host, head: right.sha, target: "gv/demo/f/right" });

    const all = await mergeForkBranches({
      hostRepo: host, target: "gv/demo/main", branches: ["gv/demo/f/left", "gv/demo/f/right"],
    });
    expect(all.ok).toBe(true);
    if (all.ok) {
      expect(all.merged).toEqual(["gv/demo/f/left", "gv/demo/f/right"]);
      expect((await git(host, "show", `${all.sha}:left.txt`)).stdout).toBe("left\n");
      expect((await git(host, "show", `${all.sha}:right.txt`)).stdout).toBe("right\n");
    }
  });

  it("pick-one semantics: only the selected fork branch is merged", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const base = await head(host, "gv/demo/main");
    await createForkBranch({ hostRepo: host, graph: "demo", root: "one", from: base });
    await createForkBranch({ hostRepo: host, graph: "demo", root: "two", from: base });
    const lane = join(root, "lane-one");
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/f/one" });
    await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: "n1", target: "gv/demo/f/one" });
    await write(lane, "one.txt", "one\n");
    const commit = await commitAll({ laneDir: lane, message: "one" });
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;
    await fetchToHost({ hostRepo: host, laneDir: lane, branch: "gv/demo/n/n1" });
    await mergeIntoTarget({ hostRepo: host, head: commit.sha, target: "gv/demo/f/one" });
    const picked = await mergeForkBranches({
      hostRepo: host, target: "gv/demo/main", branches: ["gv/demo/f/one"],
    });
    expect(picked.ok).toBe(true);
    if (picked.ok) expect(picked.merged).toEqual(["gv/demo/f/one"]);
    const tree = (await git(host, "ls-tree", "-r", "--name-only", "gv/demo/main")).stdout;
    expect(tree).toContain("one.txt");
    expect(tree).not.toContain("two.txt");
  });

  it("reports conflicted paths from a fork merge", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const base = await head(host, "gv/demo/main");
    await createForkBranch({ hostRepo: host, graph: "demo", root: "left", from: base });
    await createForkBranch({ hostRepo: host, graph: "demo", root: "right", from: base });
    for (const [rootName, text] of [["left", "left\n"], ["right", "right\n"]] as const) {
      const lane = join(root, `lane-${rootName}`);
      await createLaneClone({ hostRepo: host, laneDir: lane, branch: `gv/demo/f/${rootName}` });
      await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: `n-${rootName}`, target: `gv/demo/f/${rootName}` });
      await write(lane, "shared.txt", text);
      const commit = await commitAll({ laneDir: lane, message: rootName });
      expect(commit.ok).toBe(true);
      if (!commit.ok) return;
      await fetchToHost({ hostRepo: host, laneDir: lane, branch: `gv/demo/n/n-${rootName}` });
      await mergeIntoTarget({ hostRepo: host, head: commit.sha, target: `gv/demo/f/${rootName}` });
    }
    const result = await mergeForkBranches({
      hostRepo: host, target: "gv/demo/main", branches: ["gv/demo/f/left", "gv/demo/f/right"],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.merged).toEqual(["gv/demo/f/left"]);
      expect(result.conflicted).toContain("shared.txt");
    }
  });
});

describe("deleteGraphBranches", () => {
  it("removes all graph refs but keeps the base branch", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const base = await head(host, "gv/demo/main");
    await createForkBranch({ hostRepo: host, graph: "demo", root: "left", from: base });
    const lane = join(root, "lane-a");
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main" });
    await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: "a", target: "gv/demo/main" });
    await write(lane, "a.txt", "a\n");
    const commit = await commitAll({ laneDir: lane, message: "a" });
    expect(commit.ok).toBe(true);
    await fetchToHost({ hostRepo: host, laneDir: lane, branch: "gv/demo/n/a" });

    const result = await deleteGraphBranches({ hostRepo: host, graph: "demo" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.deleted).toEqual(expect.arrayContaining([
        "refs/heads/gv/demo/main", "refs/heads/gv/demo/f/left", "refs/heads/gv/demo/n/a",
        "refs/graphview/gv/demo/n/a",
      ]));
    }
    expect(await refExists(host, "refs/heads/gv/demo/main")).toBe(false);
    expect(await refExists(host, "refs/heads/main")).toBe(true);
    expect(await head(host, "main")).toBe(base);
  });
});

describe("systemGitRunner", () => {
  it("returns failed results with stderr", async () => {
    const result = await systemGitRunner(["definitely-not-a-git-command"], host);
    expect(result.ok).toBe(false);
    expect(result.stderr.length).toBeGreaterThan(0);
  });
});
