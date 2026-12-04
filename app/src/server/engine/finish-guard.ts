// Finish / Reset guards: detect unsaved work before deleting lane clones and branches.
// Uses the injectable GitRunner so tests can run without a real git repo.

import type { GitRunner } from "./gitflow.ts";
import { join } from "node:path";
import { readdir } from "node:fs/promises";
import { projectId } from "./paths.ts";

export interface UnsavedItem {
  kind: "lane" | "branch";
  name: string;
  detail: string;
}

/** Check a lane clone for uncommitted/untracked changes or commits not reachable from the host graph branch. */
async function checkLaneClone(
  laneDir: string,
  host: string,
  graphBranch: string,
  runner: GitRunner
): Promise<UnsavedItem | null> {
  const stash = await runner(["rev-parse", "--verify", "refs/stash"], laneDir);
  if (stash.ok) return { kind: "lane", name: laneDir, detail: `recoverable stash ${stash.stdout.trim()} would be removed` };

  // Check for uncommitted or untracked changes
  const status = await runner(["status", "--porcelain"], laneDir);
  if (!status.ok) {
    return { kind: "lane", name: laneDir, detail: `git status failed: ${status.stderr}` };
  }
  if (status.stdout.trim().length > 0) {
    return { kind: "lane", name: laneDir, detail: "uncommitted or untracked changes" };
  }

  const current = await runner(["branch", "--show-current"], laneDir);
  const published = current.ok && current.stdout.trim();
  if (!published) return { kind: "lane", name: laneDir, detail: "lane HEAD is detached or unreadable" };
  const head = await runner(["rev-parse", "HEAD"], laneDir);
  const included = head.ok && ((await runner(["merge-base", "--is-ancestor", head.stdout.trim(), `refs/heads/${published}`], host)).ok
    || (await runner(["merge-base", "--is-ancestor", head.stdout.trim(), graphBranch], host)).ok);
  return included ? null : { kind: "lane", name: laneDir, detail: `lane has commits not published to ${published}` };
}

/** Check if a graph branch (or its node/fork branches) has commits not merged into baseBranch. */
async function checkGraphBranches(
  hostRepo: string,
  graph: string,
  baseBranch: string,
  runner: GitRunner
): Promise<UnsavedItem[]> {
  const unsaved: UnsavedItem[] = [];

  const refs = await runner(["for-each-ref", "--format=%(refname:short)", `refs/heads/gv/${graph}/`], hostRepo);
  if (refs.ok) {
    for (const branch of refs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      const included = await runner(["merge-base", "--is-ancestor", branch, baseBranch], hostRepo);
      if (!included.ok) unsaved.push({ kind: "branch", name: branch, detail: `has commits not merged into ${baseBranch}` });
    }
  }
  return unsaved;
}

/**
 * Detect unsaved work before finishing or resetting a graph.
 * Returns { ok: true } if clean, or { ok: false, unsaved: [...] } if there is unsaved work.
 */
export async function detectUnsavedWork(args: {
  /** Engine data directory (where lane clones live). */
  dataDir: string;
  /** Project directory (host repo). */
  projectDir: string;
  /** Graph name. */
  graph: string;
  /** Base branch the run started from (doc.baseBranch). */
  baseBranch: string;
  /** Graph branch (gv/<graph>/main) - the merge target. */
  graphBranch: string;
  /** Injectable git runner. */
  runner: GitRunner;
}): Promise<{ ok: true } | { ok: false; unsaved: UnsavedItem[] }> {
  const { dataDir, projectDir, graph, baseBranch, graphBranch, runner } = args;
  const unsaved: UnsavedItem[] = [];

  // 1) Check all lane clones under the graph's lane directory
  const laneRootDir = join(dataDir, "lanes", projectId(projectDir), graph);
  let lanes: string[] = [];
  try {
    const entries = await readdir(laneRootDir, { withFileTypes: true });
    lanes = entries.filter((e) => e.isDirectory()).map((e) => join(laneRootDir, e.name));
  } catch {
    // No lane directory or not accessible
  }

  for (const laneDir of lanes) {
    const item = await checkLaneClone(laneDir, projectDir, graphBranch, runner);
    if (item) unsaved.push(item);
  }

  // 2) Check graph branches (gv/<graph>/main, gv/<graph>/n/*, gv/<graph>/f/*)
  const branchItems = await checkGraphBranches(projectDir, graph, baseBranch, runner);
  unsaved.push(...branchItems);

  if (unsaved.length > 0) {
    return { ok: false, unsaved };
  }
  return { ok: true };
}