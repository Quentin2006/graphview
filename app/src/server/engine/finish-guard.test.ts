// Finish-guard tests: detectUnsavedWork detects unmerged work on lanes and graph branches.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { detectUnsavedWork, type UnsavedItem } from "./finish-guard.ts";
import { commitAll, createLaneClone, ensureGraphBranch, startNodeBranch, systemGitRunner } from "./gitflow.ts";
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
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main", runner: systemGitRunner });
    await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: "a", target: "gv/demo/main", runner: systemGitRunner });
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
    }
  });

  it("detects a lane clone with commits not reachable from graph branch", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-b");
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main", runner: systemGitRunner });
    await startNodeBranch({ hostRepo: host, laneDir: lane, graph: "demo", node: "b", target: "gv/demo/main", runner: systemGitRunner });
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
  });

  it("returns ok when lane work IS merged into graph branch", async () => {
    await ensureGraphBranch({ hostRepo: host, graph: "demo" });
    const laneRoot = join(dataDir, "lanes", pid, "demo");
    await mkdir(laneRoot, { recursive: true });
    const lane = join(laneRoot, "lane-c");
    await createLaneClone({ hostRepo: host, laneDir: lane, branch: "gv/demo/main", runner: systemGitRunner });
    // Leave the lane clean (no commits, same as graph branch)
    
    const result = await detectUnsavedWork({
      dataDir, projectDir: host, graph: "demo",
      baseBranch: "main", graphBranch: "gv/demo/main", runner: systemGitRunner,
    });
    expect(result.ok).toBe(true);
  });
});
