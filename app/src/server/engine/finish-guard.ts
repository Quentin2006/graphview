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

/**
 * Resolve candidate "remote base" refs for the base branch: its configured upstream
 * plus refs/remotes/origin/<baseBranch> if present. Best effort: may return an empty
 * list (no remote configured, offline, etc.). Deduplicated, verified to exist.
 */
async function resolveRemoteBaseRefs(
  baseBranch: string,
  hostRepo: string,
  runner: GitRunner
): Promise<string[]> {
  const refs: string[] = [];
  const seen = new Set<string>();
  const add = (name: string) => {
    if (!name || seen.has(name)) return;
    seen.add(name);
    refs.push(name);
  };
  const verify = async (name: string) => {
    const result = await runner(["rev-parse", "--verify", name], hostRepo);
    return result.ok ? result.stdout.trim() : null;
  };
  const upstream = await runner(["rev-parse", "--abbrev-ref", `${baseBranch}@{upstream}`], hostRepo);
  if (upstream.ok) {
    const name = upstream.stdout.trim().split("\n")[0];
    if (name && name !== "@" && (await verify(name))) add(name);
  }
  const remoteBase = `refs/remotes/origin/${baseBranch}`;
  if (await verify(remoteBase)) add(remoteBase);
  return refs;
}

/**
 * Is `head` an ancestor of baseBranch or any of the resolved remote base refs?
 * Remote refs cover the case where the PR was merged on the remote (e.g. GitHub)
 * while the host's checkout of the base branch is stale.
 */
async function mergedIntoBase(
  head: string,
  baseBranch: string,
  remoteBases: string[],
  hostRepo: string,
  runner: GitRunner
): Promise<boolean> {
  if ((await runner(["merge-base", "--is-ancestor", head, baseBranch], hostRepo)).ok) return true;
  for (const remoteBase of remoteBases) {
    if ((await runner(["merge-base", "--is-ancestor", head, remoteBase], hostRepo)).ok) return true;
  }
  return false;
}

/** Check a lane clone for uncommitted/untracked changes or commits not reachable from the host graph branch. */
async function checkLaneClone(
  laneDir: string,
  host: string,
  graphBranch: string,
  remoteBases: string[],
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
  if (!head.ok) return { kind: "lane", name: laneDir, detail: `lane HEAD is unreadable` };
  const headSha = head.stdout.trim();
  let included = head.ok && ((await runner(["merge-base", "--is-ancestor", headSha, `refs/heads/${published}`], host)).ok
    || (await runner(["merge-base", "--is-ancestor", headSha, graphBranch], host)).ok);
  if (!included) {
    const remotePublished = `refs/remotes/origin/${published}`;
    if ((await runner(["rev-parse", "--verify", remotePublished], host)).ok
      && (await runner(["merge-base", "--is-ancestor", headSha, remotePublished], host)).ok) {
      included = true;
    }
  }
  if (!included) {
    included = await mergedIntoBase(headSha, published, remoteBases, host, runner);
  }
  return included ? null : { kind: "lane", name: laneDir, detail: `lane has commits not published to ${published}` };
}

/** Check if a graph branch (or its node/fork branches) has commits not merged into baseBranch. */
async function checkGraphBranches(
  hostRepo: string,
  graph: string,
  baseBranch: string,
  remoteBases: string[],
  runner: GitRunner
): Promise<UnsavedItem[]> {
  const unsaved: UnsavedItem[] = [];

  const refs = await runner(["for-each-ref", "--format=%(refname:short)", `refs/heads/gv/${graph}/`], hostRepo);
  if (refs.ok) {
    for (const branch of refs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
      const included = await mergedIntoBase(branch, baseBranch, remoteBases, hostRepo, runner);
      if (!included) unsaved.push({ kind: "branch", name: branch, detail: `has commits not merged into ${baseBranch}` });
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

  // 0) Best-effort fetch so remote refs are fresh: a merged PR may have landed on
  // the remote while the host checkout of the base branch is stale. Any failure
  // (no remote, offline, auth) is ignored - the guard stays conservative.
  try {
    await runner(["fetch", "--quiet"], projectDir);
  } catch {
    // Best effort only; never surface fetch failures as unsaved work.
  }
  const remoteBases = await resolveRemoteBaseRefs(baseBranch, projectDir, runner);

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
    const item = await checkLaneClone(laneDir, projectDir, graphBranch, remoteBases, runner);
    if (item) unsaved.push(item);
  }

  // 2) Check graph branches (gv/<graph>/main, gv/<graph>/n/*, gv/<graph>/f/*)
  const branchItems = await checkGraphBranches(projectDir, graph, baseBranch, remoteBases, runner);
  unsaved.push(...branchItems);

  if (unsaved.length > 0) {
    return { ok: false, unsaved };
  }
  return { ok: true };
}