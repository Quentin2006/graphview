// Finish / Reset guards: detect unsaved work before deleting lane clones and branches.
// Uses the injectable GitRunner so tests can run without a real git repo.

import type { GitRunner, GitResult } from "./gitflow.ts";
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
  graphBranch: string,
  runner: GitRunner
): Promise<UnsavedItem | null> {
  // Check for uncommitted or untracked changes
  const status = await runner(["status", "--porcelain"], laneDir);
  if (!status.ok) {
    return { kind: "lane", name: laneDir, detail: `git status failed: ${status.stderr}` };
  }
  if (status.stdout.trim().length > 0) {
    return { kind: "lane", name: laneDir, detail: "uncommitted or untracked changes" };
  }

  // Check for commits on the lane clone's HEAD not reachable from the host graph branch
  // First, find the current branch in the lane clone
  const branchResult = await runner(["branch", "--show-current"], laneDir);
  if (!branchResult.ok) {
    return { kind: "lane", name: laneDir, detail: `git branch --show-current failed: ${branchResult.stderr}` };
  }
  const currentBranch = branchResult.stdout.trim();
  if (!currentBranch) {
    // Detached HEAD - check if it has commits not in graphBranch
    const headResult = await runner(["rev-parse", "HEAD"], laneDir);
    if (!headResult.ok) return null;
    const headSha = headResult.stdout.trim();
    const mergeBase = await runner(["merge-base", headSha, graphBranch], laneDir);
    if (!mergeBase.ok) return null;
    const baseSha = mergeBase.stdout.trim();
    if (baseSha !== headSha) {
      return { kind: "lane", name: laneDir, detail: `commits on detached HEAD not in ${graphBranch}` };
    }
    return null;
  }

  // Check if current branch has commits not reachable from graphBranch
  const mergeBase = await runner(["merge-base", currentBranch, graphBranch], laneDir);
  if (!mergeBase.ok) return null;
  const baseSha = mergeBase.stdout.trim();
  const headResult = await runner(["rev-parse", currentBranch], laneDir);
  if (!headResult.ok) return null;
  const headSha = headResult.stdout.trim();

  if (baseSha !== headSha) {
    return { kind: "lane", name: laneDir, detail: `branch "${currentBranch}" has commits not in ${graphBranch}` };
  }

  return null;
}

/** Check if a graph branch (or its node/fork branches) has commits not merged into baseBranch. */
async function checkGraphBranches(
  hostRepo: string,
  graph: string,
  baseBranch: string,
  runner: GitRunner
): Promise<UnsavedItem[]> {
  const unsaved: UnsavedItem[] = [];

  // Check gv/<graph>/main
  const graphBranch = `gv/${graph}/main`;
  const exists = await runner(["show-ref", "--verify", "--quiet", `refs/heads/${graphBranch}`], hostRepo);
  if (exists.ok) {
    const mergeBase = await runner(["merge-base", graphBranch, baseBranch], hostRepo);
    if (mergeBase.ok) {
      const baseSha = mergeBase.stdout.trim();
      const headResult = await runner(["rev-parse", graphBranch], hostRepo);
      if (headResult.ok) {
        const headSha = headResult.stdout.trim();
        if (baseSha !== headSha) {
          unsaved.push({
            kind: "branch",
            name: graphBranch,
            detail: `has commits not merged into ${baseBranch}`
          });
        }
      }
    }
  }

  // Check node branches: gv/<graph>/n/*
  const nodeRefs = await runner(["for-each-ref", "--format=%(refname:short)", `refs/heads/gv/${graph}/n/`], hostRepo);
  if (nodeRefs.ok) {
    for (const branch of nodeRefs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      const mergeBase = await runner(["merge-base", branch, baseBranch], hostRepo);
      if (mergeBase.ok) {
        const baseSha = mergeBase.stdout.trim();
        const headResult = await runner(["rev-parse", branch], hostRepo);
        if (headResult.ok) {
          const headSha = headResult.stdout.trim();
          if (baseSha !== headSha) {
            unsaved.push({
              kind: "branch",
              name: branch,
              detail: `has commits not merged into ${baseBranch}`
            });
          }
        }
      }
    }
  }

  // Check fork branches: gv/<graph>/f/*
  const forkRefs = await runner(["for-each-ref", "--format=%(refname:short)", `refs/heads/gv/${graph}/f/`], hostRepo);
  if (forkRefs.ok) {
    for (const branch of forkRefs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      const mergeBase = await runner(["merge-base", branch, baseBranch], hostRepo);
      if (mergeBase.ok) {
        const baseSha = mergeBase.stdout.trim();
        const headResult = await runner(["rev-parse", branch], hostRepo);
        if (headResult.ok) {
          const headSha = headResult.stdout.trim();
          if (baseSha !== headSha) {
            unsaved.push({
              kind: "branch",
              name: branch,
              detail: `has commits not merged into ${baseBranch}`
            });
          }
        }
      }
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
    const item = await checkLaneClone(laneDir, graphBranch, runner);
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