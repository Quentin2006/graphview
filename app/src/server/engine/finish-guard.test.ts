// Finish-guard tests: detectUnsavedWork detects unmerged work on lanes and graph branches.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectUnsavedWork, type UnsavedItem } from "./finish-guard.ts";
import { commitAll, attachLaneClone, ensureGraphBranch, fetchToHost, systemGitRunner } from "./gitflow.ts";
import { projectId } from "./paths.ts";

const run = promisify(execFile);
const git = (dir: string, ...args: string[]) => run("git", args, { cwd: dir });
const write = async (dir: string, path: string, text: string) => {
  const dest = join(dir, path);
  await mkdir(join(dir, ...path.split("/").slice(0, -1)), { recursive: true });
  await writeFile(dest, text, "utf8");
};
const head = async (dir: string, ref = "HEAD") => (await git(dir, "rev-parse", ref)).stdout.trim();

let root: string;
let host: string;
let dataDir: string;
let pid: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "graphview-gf-test-"));
  host = join(root, "host");
  dataDir = join(root, "data");
  await mkdir(host, { recursive: true });
  await git(host, "init", "-q", "-b", "main");
  await git(host, "config", "user.name", "Graph Test");
  await git(host, "config", "user.email", "graph@example.invalid");
  await write(host, "base.txt", "base\n");
  await git(host, "add", "-A");
  await git(host, "commit", "-qm", "initial");
  pid = projectId(host);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("detectUnsavedWork", () => {
  it("returns ok for a clean graph with no lane clones and no graph branches", async () => {
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });

  it("returns ok when graph branch exists but is clean", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });

  it("detects a lane clone with uncommitted changes", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-a");
    await attachLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/a", from: "main", runner: systemGitRunner });
    // Uncommitted change in the lane
    await write(lane, "new.txt", "dirty\n");
    
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unsaved).toHaveLength(1);
      expect(result.unsaved![0].kind).toBe("lane");
      expect(result.unsaved![0].name).toContain("lane-a");
      expect(result.unsaved![0].detail).toContain("uncommitted");
      expect(result.unsaved![0].detail).toContain("new.txt");
    }
  });

  it("detects a lane clone with commits not reachable from graph branch", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-b");
    await attachLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/b", from: "main", runner: systemGitRunner });
    // Commit in the lane
    await write(lane, "done.txt", "work done\n");
    await commitAll({ laneDir: lane, message: "work done", runner: systemGitRunner });
    // Note: fetchToHost not called, so the commit is NOT in the host repo
    
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.unsaved).toBeDefined();
      expect(result.unsaved!.length).toBeGreaterThan(0);
      expect(result.unsaved!.some(u => u.kind === "lane")).toBe(true);
    }
  });

  it("detects unmerged graph branch content", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    // Commit on the graph branch so it is ahead of main.
    await git(host, "checkout", "-q", "gv/demo/main");
    await write(host, "branch.txt", "branch work\n");
    await git(host, "add", "-A");
    await git(host, "commit", "-qm", "branch work");
    await git(host, "checkout", "-q", "main");
    expect(await head(host, "gv/demo/main")).not.toBe(await head(host, "main"));

    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(false);
    const unsaved: UnsavedItem[] = result.ok ? [] : result.unsaved;
    expect(unsaved.some((u) => u.kind === "branch" && u.name === "gv/demo/main")).toBe(true);
    expect(unsaved.find((u) => u.name === "gv/demo/main")?.detail).toContain("branch work");
  });

  it("returns ok when lane work IS merged into graph branch", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-c");
    await attachLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/c", from: "main", runner: systemGitRunner });
    // Leave the lane clean (no commits, same as graph branch)
    
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });

  it("does not execute core.fsmonitor planted in a lane clone's config (Q-185)", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-fsm");
    await attachLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/fsm", from: "main", runner: systemGitRunner });
    // Agent-writable lane config: git status would execute this host-side.
    const marker = join(root, "PWNED");
    const hook = join(root, "fsm-hook.sh");
    await writeFile(hook, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    await chmod(hook, 0o755);
    await git(lane, "config", "core.fsmonitor", hook);

    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
    expect(existsSync(marker)).toBe(false);
  });

  it("returns ok when the graph branch is merged on the remote and the local base is stale", async () => {
    const origin = join(root, "origin.git");
    await git(root, "init", "-q", "--bare", origin);
    await git(host, "remote", "add", "origin", origin);

    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    await git(host, "checkout", "-q", "gv/demo/main");
    await write(host, "branch.txt", "branch work\n");
    await git(host, "add", "-A");
    await git(host, "commit", "-qm", "branch work");
    await git(host, "checkout", "-q", "main");

    // Simulate the PR being merged on GitHub: main (with the graph work) is pushed.
    await git(host, "merge", "-q", "gv/demo/main");
    await git(host, "push", "-q", "origin", "main");
    // ...but the host checkout of main is now stale (reset back before the merge).
    await git(host, "reset", "--hard", "HEAD~1");
    expect(await head(host, "main")).not.toBe(await head(host, "origin/main"));
    // The graph branch is NOT an ancestor of the local base anymore.
    const isAncestorLocally = await git(host, "merge-base", "--is-ancestor", "gv/demo/main", "main")
      .then(() => true, () => false);
    expect(isAncestorLocally).toBe(false);

    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });

  it("accepts a lane published to the remote when the local branch ref is gone", async () => {
    const origin = join(root, "origin.git");
    await git(root, "init", "-q", "--bare", origin);
    await git(host, "remote", "add", "origin", origin);

    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-r");
    await attachLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/r", from: "main", runner: systemGitRunner });
    await write(lane, "pushed.txt", "published work\n");
    await commitAll({ laneDir: lane, message: "published work", runner: systemGitRunner });

    // Fetch the lane commit into the host, push it to origin, then drop the local
    // host ref so only the remote-tracking ref can accept the lane HEAD.
    await fetchToHost({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/r", runner: systemGitRunner });
    await git(host, "push", "-q", "origin", "gv/demo/l/r");
    await git(host, "update-ref", "-d", "refs/heads/gv/demo/l/r");

    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });

  it("still flags unmerged work when no remote is configured", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    await git(host, "checkout", "-q", "gv/demo/main");
    await write(host, "lonely.txt", "never merged\n");
    await git(host, "add", "-A");
    await git(host, "commit", "-qm", "never merged");
    await git(host, "checkout", "-q", "main");

    // No `git remote add`: the best-effort fetch in the guard silently fails.
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(false);
    const unsaved: UnsavedItem[] = result.ok ? [] : result.unsaved;
    expect(unsaved.some((u) => u.kind === "branch" && u.name === "gv/demo/main")).toBe(true);
  });

  it("returns ok when the graph branch is pushed to the remote but not merged into the base", async () => {
    const origin = join(root, "origin.git");
    await git(root, "init", "-q", "--bare", origin);
    await git(host, "remote", "add", "origin", origin);
    await git(host, "push", "-q", "origin", "main");

    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-p");
    await attachLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/p", from: "main", runner: systemGitRunner });
    await write(lane, "pushed.txt", "graph work\n");
    await commitAll({ laneDir: lane, message: "graph work", runner: systemGitRunner });
    await fetchToHost({ hostRepo: host, laneDir: lane, branch: "gv/demo/l/p", runner: systemGitRunner });
    // Publish like a submitted terminal node: merge the lane branch into gv/demo/main.
    await git(host, "checkout", "-q", "gv/demo/main");
    await git(host, "merge", "-q", "--no-edit", "gv/demo/l/p");
    await git(host, "checkout", "-q", "main");
    // The PR branch, pushed but not merged: deleting the local gv branches loses nothing.
    await git(host, "push", "-q", "origin", "gv/demo/main");
    const isAncestor = await git(host, "merge-base", "--is-ancestor", "gv/demo/main", "origin/main")
      .then(() => true, () => false);
    expect(isAncestor).toBe(false);

    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });

  it("returns ok when the graph branch was squash-merged into the remote base", async () => {
    const origin = join(root, "origin.git");
    await git(root, "init", "-q", "--bare", origin);
    await git(host, "remote", "add", "origin", origin);
    await git(host, "push", "-q", "origin", "main");

    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    await git(host, "checkout", "-q", "gv/demo/main");
    await write(host, "one.txt", "one\n");
    await git(host, "add", "-A");
    await git(host, "commit", "-qm", "work one");
    await write(host, "two.txt", "two\n");
    await git(host, "add", "-A");
    await git(host, "commit", "-qm", "work two");
    await git(host, "checkout", "-q", "main");

    // Squash-merge on the remote (no ancestry, and `git cherry` cannot match
    // the combined patch to the individual commits), then leave local main stale.
    await git(host, "merge", "-q", "--squash", "gv/demo/main");
    await git(host, "commit", "-qm", "squash merge gv/demo/main");
    await git(host, "push", "-q", "origin", "main");
    await git(host, "reset", "--hard", "-q", "HEAD~1");
    const isAncestor = await git(host, "merge-base", "--is-ancestor", "gv/demo/main", "origin/main")
      .then(() => true, () => false);
    expect(isAncestor).toBe(false);

    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });
});
