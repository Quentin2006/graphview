import { execFile } from "node:child_process";
import { chmod, lstat, mkdtemp, mkdir, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  addWorktree,
  changedFiles,
  commitFiles,
  diffStat,
  gitInfo,
  linkDeps,
  mergeInto,
  removeWorktree,
  snapshot,
  unlinkDeps,
} from "./worktree.ts";

const run = promisify(execFile);
const git = (dir: string, ...args: string[]) => run("git", args, { cwd: dir });
const write = async (dir: string, path: string, text: string) => {
  const dest = join(dir, path);
  await mkdir(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
  await writeFile(dest, text, "utf8");
};
const read = (dir: string, path: string) => readFile(join(dir, path), "utf8");

let root: string;
let repo: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "graphview-wt-test-"));
  repo = join(root, "repo");
  await mkdir(repo, { recursive: true });
  await git(repo, "init", "-q");
  await git(repo, "config", "user.name", "Test");
  await git(repo, "config", "user.email", "test@example.invalid");
  await write(repo, "base.txt", "base\n");
  await git(repo, "add", "-A");
  await git(repo, "commit", "-qm", "initial");
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("gitInfo", () => {
  it("detects the repository and git version", async () => {
    const info = await gitInfo(repo);
    expect(info.ok).toBe(true);
    if (info.ok) {
      expect(info.topLevel).toBe(repo);
      expect(info.version).toMatch(/^git version \d+\.\d+/);
    }
  });

  it("reports a non-repository directory", async () => {
    expect(await gitInfo(root)).toEqual({ ok: false, error: "forks need a git repository" });
  });
});

describe("snapshot", () => {
  it("captures modified, untracked and deleted files without touching status, index or HEAD", async () => {
    await write(repo, "base.txt", "changed\n");
    await write(repo, "new.txt", "new\n");
    await write(repo, "sub/deep.txt", "deep\n");
    await rm(join(repo, "base.txt"));
    await write(repo, "base.txt", "changed\n"); // "deleted" is exercised via a second file below
    await write(repo, "gone.txt", "gone\n");
    await git(repo, "add", "gone.txt");
    const beforeStatus = (await git(repo, "status", "--porcelain")).stdout;
    const beforeHead = (await git(repo, "rev-parse", "HEAD")).stdout;
    const beforeIndex = (await git(repo, "ls-files", "-s")).stdout;

    const sha = await snapshot(repo);

    expect(sha).toMatch(/^[0-9a-f]{40}$/);
    expect((await git(repo, "status", "--porcelain")).stdout).toBe(beforeStatus);
    expect((await git(repo, "rev-parse", "HEAD")).stdout).toBe(beforeHead);
    expect((await git(repo, "ls-files", "-s")).stdout).toBe(beforeIndex);
    const tree = (await git(repo, "ls-tree", "-r", "--name-only", sha)).stdout.split("\n").filter(Boolean);
    expect(tree).toContain("new.txt");
    expect(tree).toContain("sub/deep.txt");
    expect(tree).toContain("base.txt");
    expect((await git(repo, "show", `${sha}:base.txt`)).stdout).toBe("changed\n");
  });

  it("includes deletions of tracked files", async () => {
    await rm(join(repo, "base.txt"));
    const sha = await snapshot(repo);
    const tree = (await git(repo, "ls-tree", "-r", "--name-only", sha)).stdout;
    expect(tree).not.toContain("base.txt");
  });
});

describe("worktrees", () => {
  it("creates isolated detached worktrees from one snapshot", async () => {
    const sha = await snapshot(repo);
    const a = join(root, "trees", "a");
    const b = join(root, "trees", "b");
    await addWorktree(repo, a, sha);
    await addWorktree(repo, b, sha);
    // idempotent
    await addWorktree(repo, a, sha);

    await write(a, "a.txt", "from a\n");
    await write(b, "b.txt", "from b\n");
    expect(await read(a, "a.txt")).toBe("from a\n");
    await expect(readFile(join(b, "a.txt"))).rejects.toThrow();
    await expect(readFile(join(repo, "a.txt"))).rejects.toThrow();
    expect((await git(repo, "rev-parse", "--abbrev-ref", "HEAD")).stdout.trim()).not.toBe("HEAD");
    expect((await git(a, "rev-parse", "HEAD")).stdout.trim()).toBe(sha);
    await removeWorktree(repo, a);
    await removeWorktree(repo, a); // idempotent
    await removeWorktree(repo, b);
  });
});

describe("linkDeps", () => {
  it("symlinks node_modules up to depth 3, skipping .git", async () => {
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    await mkdir(join(repo, "sub", "node_modules"), { recursive: true });
    await mkdir(join(repo, "a", "b", "c", "node_modules"), { recursive: true });
    await mkdir(join(repo, "a", "b", "c", "d", "node_modules"), { recursive: true });
    const sha = await snapshot(repo);
    const wt = join(root, "deps-wt");
    await addWorktree(repo, wt, sha);
    const linked = await linkDeps(repo, wt);
    expect(linked).toContain("node_modules");
    expect(linked).toContain("sub/node_modules");
    expect(linked).toContain("a/b/c/node_modules");
    expect(linked).not.toContain("a/b/c/d/node_modules");
    expect((await run("readlink", [join(wt, "node_modules")])).stdout.trim()).toBe(join(repo, "node_modules"));
    expect(await linkDeps(repo, wt)).toEqual([]);
    await removeWorktree(repo, wt);
  });

  it("seeds links at the canonical source path so container mounts resolve", async () => {
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    const alias = join(root, "repo-alias");
    await symlink(repo, alias, "dir");
    const sha = await snapshot(repo);
    const wt = join(root, "deps-canonical-wt");
    await addWorktree(repo, wt, sha);
    await linkDeps(alias, wt);
    // Container mounts are canonicalised (realpath), so a raw alias target would not resolve there.
    expect((await run("readlink", [join(wt, "node_modules")])).stdout.trim()).toBe(await realpath(join(repo, "node_modules")));
    await removeWorktree(repo, wt);
  });
});

describe("unlinkDeps", () => {
  it("removes untracked node_modules symlinks pointing outside", async () => {
    const outside = join(root, "outside-deps");
    await mkdir(outside, { recursive: true });
    const sha = await snapshot(repo);
    const wt = join(root, "deps-untracked-wt");
    await addWorktree(repo, wt, sha);
    await mkdir(join(wt, "node_modules"), { recursive: true });
    await symlink(outside, join(wt, "node_modules", "shared"), "dir");
    await unlinkDeps(wt);
    await expect(lstat(join(wt, "node_modules", "shared"))).rejects.toThrow();
    await removeWorktree(repo, wt);
  });

  it("never deletes a tracked node_modules symlink", async () => {
    const outside = join(root, "tracked-deps");
    await mkdir(outside, { recursive: true });
    await mkdir(join(repo, "node_modules"), { recursive: true });
    await symlink(outside, join(repo, "node_modules", "shared"), "dir");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "track a dependency symlink");
    const sha = await snapshot(repo);
    const wt = join(root, "deps-tracked-wt");
    await addWorktree(repo, wt, sha);
    await unlinkDeps(wt);
    expect((await lstat(join(wt, "node_modules", "shared"))).isSymbolicLink()).toBe(true);
    await removeWorktree(repo, wt);
  });
});

// merge-tree --write-tree --merge-base needs git >= 2.40 (see worktree.ts).
const info = await gitInfo(process.cwd());
const mergeReason = info.ok ? "" : `merge tests skipped: ${info.error}`;

describe.skipIf(!info.ok)(`mergeInto${mergeReason ? ` (${mergeReason})` : ""}`, () => {
  it("merges two branches editing different files, sequentially", async () => {
    const sha = await snapshot(repo);
    const a = join(root, "branches", "a");
    const b = join(root, "branches", "b");
    await addWorktree(repo, a, sha);
    await addWorktree(repo, b, sha);
    await write(a, "a.txt", "A\n");
    await write(b, "b.txt", "B\n");
    const branchA = await snapshot(a);
    const branchB = await snapshot(b);
    const first = await mergeInto(repo, sha, branchA);
    expect(first.changed).toContain("a.txt");
    expect(first.conflicts).toEqual([]);
    const second = await mergeInto(repo, sha, branchB);
    expect(second.changed).toContain("b.txt");
    expect(second.conflicts).toEqual([]);
    expect(await read(repo, "a.txt")).toBe("A\n");
    expect(await read(repo, "b.txt")).toBe("B\n");
    // Changed files and diffstat are readable.
    expect(await changedFiles(repo, sha, branchA)).toContain("a.txt");
    expect(await diffStat(repo, sha, branchA)).toMatch(/a\.txt/);
    await removeWorktree(repo, a);
    await removeWorktree(repo, b);
  });

  it("reports conflicts and leaves conflict markers", async () => {
    const sha = await snapshot(repo);
    const a = join(root, "conflict-a");
    await addWorktree(repo, a, sha);
    await write(a, "base.txt", "from branch\n");
    const branch = await snapshot(a);
    await write(repo, "base.txt", "from target\n");
    const result = await mergeInto(repo, sha, branch);
    expect(result.conflicts).toContain("base.txt");
    expect(result.changed).toContain("base.txt");
    const text = await read(repo, "base.txt");
    expect(text).toContain("<<<<<<<");
    expect(text).toContain(">>>>>>>");
    expect(text).toContain("from target");
    expect(text).toContain("from branch");
    await removeWorktree(repo, a);
  });

  it("keeps uncommitted target edits in untouched files", async () => {
    const sha = await snapshot(repo);
    const a = join(root, "untouched-a");
    await addWorktree(repo, a, sha);
    await write(a, "branch.txt", "from branch\n");
    const branch = await snapshot(a);
    await write(repo, "mine.txt", "mine\n");
    const result = await mergeInto(repo, sha, branch);
    expect(result.conflicts).toEqual([]);
    expect(await read(repo, "mine.txt")).toBe("mine\n");
    expect(await read(repo, "branch.txt")).toBe("from branch\n");
    await removeWorktree(repo, a);
  });

  it("ignores linked node_modules symlinks even when gitignore only matches directories", async () => {
    await write(repo, ".gitignore", "node_modules/\n");
    await mkdir(join(repo, "node_modules", "pkg"), { recursive: true });
    await write(repo, "node_modules/pkg/index.js", "module.exports = 1\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "ignore deps");
    const sha = await snapshot(repo);
    const a = join(root, "deps-branch");
    await addWorktree(repo, a, sha);
    const linked = await linkDeps(repo, a);
    expect(linked).toContain("node_modules");
    await write(a, "branch.txt", "branch\n");
    const branch = await snapshot(a);
    expect(await changedFiles(repo, sha, branch)).not.toContain("node_modules");
    expect(await diffStat(repo, sha, branch)).not.toContain("node_modules");
    const result = await mergeInto(repo, sha, branch);
    expect(result.changed).toContain("branch.txt");
    expect(result.changed).not.toContain("node_modules");
    expect(result.conflicts).toEqual([]);
    expect((await stat(join(repo, "node_modules"))).isDirectory()).toBe(true); // real dir, untouched
    expect(await read(repo, "branch.txt")).toBe("branch\n");
    await removeWorktree(repo, a);
  });

  it("preserves executable bits and symlinks when merging", async () => {
    const sha = await snapshot(repo);
    const a = join(root, "mode-branch");
    await addWorktree(repo, a, sha);
    await write(a, "script.sh", "#!/bin/sh\necho hi\n");
    await chmod(join(a, "script.sh"), 0o755);
    await write(a, "target.txt", "target\n");
    await symlink("target.txt", join(a, "link"));
    const branch = await snapshot(a);
    const result = await mergeInto(repo, sha, branch);
    expect(result.changed).toEqual(expect.arrayContaining(["script.sh", "link"]));
    expect((await stat(join(repo, "script.sh"))).mode & 0o111).toBeTruthy();
    expect(await readlink(join(repo, "link"))).toBe("target.txt");
    await removeWorktree(repo, a);
  });

  it("replaces a file with a directory and a directory with a file during merge", async () => {
    await write(repo, "swap", "file\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "add swap");
    const sha = await snapshot(repo);
    const a = join(root, "swap-branch");
    await addWorktree(repo, a, sha);
    await rm(join(a, "swap"));
    await mkdir(join(a, "swap"));
    await write(a, "swap/inside.txt", "inside\n");
    const branch = await snapshot(a);
    const result = await mergeInto(repo, sha, branch);
    expect(result.changed).toContain("swap/inside.txt");
    expect(await read(repo, "swap/inside.txt")).toBe("inside\n");
    await removeWorktree(repo, a);
  });

  it("does not delete files outside the repo through a branch-committed symlink", async () => {
    await write(repo, "link/secret.txt", "repo secret\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "add link");
    const sha = (await git(repo, "rev-parse", "HEAD")).stdout.trim();
    const victim = join(root, "victim");
    await mkdir(victim, { recursive: true });
    await writeFile(join(victim, "secret.txt"), "victim\n", "utf8");
    const a = join(root, "symlink-branch");
    await addWorktree(repo, a, sha);
    await rm(join(a, "link"), { recursive: true, force: true });
    await symlink(victim, join(a, "link"));
    await git(a, "add", "-A");
    await git(a, "commit", "-qm", "replace link with symlink");
    const branch = (await git(a, "rev-parse", "HEAD")).stdout.trim();
    const result = await mergeInto(repo, sha, branch);
    expect(result.changed).toContain("link");
    expect(await readFile(join(victim, "secret.txt"), "utf8")).toBe("victim\n");
    expect(await readlink(join(repo, "link"))).toBe(victim);
    await removeWorktree(repo, a);
  });

  it("writes deletions from the branch into the target", async () => {
    await write(repo, "to-delete.txt", "bye\n");
    await git(repo, "add", "-A");
    await git(repo, "commit", "-qm", "add file");
    const sha = await snapshot(repo);
    const a = join(root, "delete-a");
    await addWorktree(repo, a, sha);
    await rm(join(a, "to-delete.txt"));
    const branch = await snapshot(a);
    const result = await mergeInto(repo, sha, branch);
    expect(result.changed).toContain("to-delete.txt");
    await expect(readFile(join(repo, "to-delete.txt"))).rejects.toThrow();
    await removeWorktree(repo, a);
  });
});

describe("nested worktrees", () => {
  it("snapshots a worktree and adds a worktree from that snapshot", async () => {
    const sha = await snapshot(repo);
    const outer = join(root, "outer");
    await addWorktree(repo, outer, sha);
    await write(outer, "outer.txt", "outer\n");
    const innerSha = await snapshot(outer);
    const inner = join(root, "inner");
    await addWorktree(repo, inner, innerSha);
    expect(await read(inner, "outer.txt")).toBe("outer\n");
    await write(inner, "inner.txt", "inner\n");
    await expect(readFile(join(outer, "inner.txt"))).rejects.toThrow();
    await removeWorktree(repo, inner);
    await removeWorktree(repo, outer);
  });
});

describe("commitFiles", () => {
  it("commits only the listed files and leaves other staged changes staged", async () => {
    await write(repo, "one.txt", "one\n");
    await write(repo, "two.txt", "two\n");
    await git(repo, "add", "one.txt", "two.txt");
    const head = await commitFiles(repo, ["one.txt"], "commit one");
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect((await git(repo, "show", "--name-only", "--format=", "HEAD")).stdout).toContain("one.txt");
    expect((await git(repo, "show", "--name-only", "--format=", "HEAD")).stdout).not.toContain("two.txt");
    expect((await git(repo, "diff", "--cached", "--name-only")).stdout.trim()).toBe("two.txt");
    await expect(commitFiles(repo, ["one.txt"], "nothing changed")).rejects.toThrow(/nothing changed/);
  });
});
