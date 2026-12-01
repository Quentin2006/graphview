// Engine-owned git operations for the branch/lane model (docs/container-isolation.md §4).
// All calls go through an injectable GitRunner built on execFile with argument arrays,
// an explicit cwd and errors that carry stderr. Agents never call these functions.
//
// Branch naming (deviation from the original §2.1/§4 text): the graph branch is
// `gv/<graph>/main`, node branches are `gv/<graph>/n/<node>` and fork branches are
// `gv/<graph>/f/<root>`. Git's files ref backend cannot store both `refs/heads/gv/x`
// and `refs/heads/gv/x/n/...`, so the graph branch gets a `/main` suffix to make it
// a proper prefix directory for its node/fork branches. Update docs to match.
import { execFile } from "node:child_process";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitResult { ok: boolean; code: number; stdout: string; stderr: string }
export type GitRunner = (args: string[], cwd: string, env?: NodeJS.ProcessEnv) => Promise<GitResult>;

/** Default runner: real git, with wrapped errors that include stderr. */
export const systemGitRunner: GitRunner = async (args, cwd, env = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err: any) {
    return {
      ok: false,
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      stderr: String(err?.stderr ?? ""),
    };
  }
};

export interface RepoRefs { head: string; baseBranch: string; dirty: boolean }

type ErrorResult = { ok: false; error: string };

function fail(error: string): ErrorResult {
  return { ok: false, error };
}

/** Human-readable error from a failed git call, always including stderr. */
function gitError(args: string[], cwd: string, result: GitResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  return `git ${args.join(" ")} failed in ${cwd}${detail ? `: ${detail}` : ""}`;
}

function cleanRef(ref: string): string {
  return ref.replace(/^\/+|\/+$/g, "");
}

/** Host git identity, used for lane commits via environment variables. */
async function hostIdentity(
  hostRepo: string,
  runner: GitRunner,
): Promise<{ name: string; email: string } | ErrorResult> {
  const name = await runner(["config", "user.name"], hostRepo);
  const email = await runner(["config", "user.email"], hostRepo);
  if (!name.ok || !name.stdout.trim() || !email.ok || !email.stdout.trim()) {
    return fail("git identity is not configured (set user.name and user.email)");
  }
  return { name: name.stdout.trim(), email: email.stdout.trim() };
}

function identityEnv(identity: { name: string; email: string }): NodeJS.ProcessEnv {
  return {
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
}

async function refExists(ref: string, cwd: string, runner: GitRunner): Promise<boolean> {
  const result = await runner(["show-ref", "--verify", "--quiet", `refs/heads/${cleanRef(ref)}`], cwd);
  return result.ok;
}

async function revParse(ref: string, cwd: string, runner: GitRunner): Promise<string | null> {
  const result = await runner(["rev-parse", "--verify", `${ref}^{commit}`], cwd);
  return result.ok ? result.stdout.trim() || null : null;
}

/**
 * Ensure the host repo has `gv/<graph>/main` from the current HEAD. The user's checkout,
 * index and HEAD are never modified; uncommitted changes are only reported.
 */
export async function ensureGraphBranch(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<
  | { ok: true; branch: string; head: string; created: boolean; dirty: boolean }
  | ErrorResult
> {
  const { hostRepo, graph, runner = systemGitRunner } = args;
  const branch = `gv/${cleanRef(graph)}/main`;
  const inside = await runner(["rev-parse", "--is-inside-work-tree"], hostRepo);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    return fail(`Graph "${graph}" needs the project folder to be a git repository. Run 'git init' in ${hostRepo} and try again.`);
  }

  const head = await revParse("HEAD", hostRepo, runner);
  if (!head) return fail("The project has no commits yet: commit something before starting a graph.");

  const status = await runner(["status", "--porcelain"], hostRepo);
  if (!status.ok) return fail(gitError(["status", "--porcelain"], hostRepo, status));
  const dirty = status.stdout.trim().length > 0;

  if (await refExists(branch, hostRepo, runner)) {
    const existing = await revParse(branch, hostRepo, runner);
    return { ok: true, branch, head: existing ?? head, created: false, dirty };
  }
  const created = await runner(["branch", branch, head], hostRepo);
  if (!created.ok) return fail(gitError(["branch", branch, head], hostRepo, created));
  return { ok: true, branch, head, created: true, dirty };
}

/** Base commit and branch name a graph started from, for the graph PR / run state. */
export async function repoRefs(hostRepo: string, runner: GitRunner = systemGitRunner): Promise<RepoRefs | ErrorResult> {
  const head = await revParse("HEAD", hostRepo, runner);
  if (!head) return fail("The project has no commits yet: commit something before starting a graph.");
  const base = await runner(["symbolic-ref", "--quiet", "--short", "HEAD"], hostRepo);
  const status = await runner(["status", "--porcelain"], hostRepo);
  if (!status.ok) return fail(gitError(["status", "--porcelain"], hostRepo, status));
  return {
    head,
    baseBranch: base.ok ? base.stdout.trim() || "HEAD" : "HEAD",
    dirty: status.stdout.trim().length > 0,
  };
}

/**
 * Clone the host repo into a lane directory. The clone's origin is the host path,
 * pushing is disabled, and identity is inherited from the host config. Existing
 * clones are fetched/reset only if clean; uncommitted work is never deleted.
 */
export async function createLaneClone(args: {
  hostRepo: string; laneDir: string; branch: string; runner?: GitRunner;
}): Promise<{ ok: true; dir: string } | ErrorResult> {
  const { hostRepo, laneDir, branch, runner = systemGitRunner } = args;
  const identity = await hostIdentity(hostRepo, runner);
  if (!("name" in identity)) return identity;

  const existing = await runner(["rev-parse", "--is-inside-work-tree"], laneDir);
  if (existing.ok && existing.stdout.trim() === "true") {
    const status = await runner(["status", "--porcelain"], laneDir);
    if (!status.ok) return fail(gitError(["status", "--porcelain"], laneDir, status));
    if (status.stdout.trim()) {
      return fail(`Lane clone ${laneDir} has uncommitted changes; refusing to reset it.`);
    }
    const fetched = await runner([
      "fetch", "origin", `+refs/heads/${cleanRef(branch)}:refs/remotes/origin/${cleanRef(branch)}`,
    ], laneDir);
    if (!fetched.ok) return fail(gitError(["fetch", "origin", branch], laneDir, fetched));
    const reset = await runner(["reset", "--hard", `origin/${branch}`], laneDir, identityEnv(identity));
    if (!reset.ok) return fail(gitError(["reset", "--hard", `origin/${branch}`], laneDir, reset));
  } else {
    await mkdir(laneDir, { recursive: true });
    const cloned = await runner(["clone", "--no-local", hostRepo, laneDir], hostRepo, identityEnv(identity));
    if (!cloned.ok) return fail(gitError(["clone", "--no-local", hostRepo, laneDir], hostRepo, cloned));
  }

  // Defense in depth: the lane must never push to the host repo.
  const disabled = await runner(["remote", "set-url", "--push", "origin", "DISABLED"], laneDir);
  if (!disabled.ok) return fail(gitError(["remote", "set-url", "--push", "origin", "DISABLED"], laneDir, disabled));
  try {
    await mkdir(join(laneDir, ".git", "hooks"), { recursive: true });
    const hook = join(laneDir, ".git", "hooks", "pre-push");
    await writeFile(hook, "#!/bin/sh\necho 'Graphview lane clones cannot push' >&2\nexit 1\n", { mode: 0o755 });
    await chmod(hook, 0o755);
  } catch (err) {
    return fail(`cannot install the lane pre-push hook in ${laneDir}: ${(err as Error).message}`);
  }

  const checkout = await runner(["checkout", "-B", branch, `origin/${branch}`], laneDir, identityEnv(identity));
  if (!checkout.ok) {
    // A branch that only exists in the host repo after a lane was cloned earlier.
    const fetched = await runner(["fetch", "origin", branch], laneDir);
    if (!fetched.ok) return fail(gitError(["fetch", "origin", branch], laneDir, fetched));
    const retry = await runner(["checkout", "-B", branch, "FETCH_HEAD"], laneDir, identityEnv(identity));
    if (!retry.ok) return fail(gitError(["checkout", "-B", branch, "FETCH_HEAD"], laneDir, retry));
  }
  const configured = await runner(["config", "user.name", identity.name], laneDir);
  if (!configured.ok) return fail(gitError(["config", "user.name", identity.name], laneDir, configured));
  const configuredEmail = await runner(["config", "user.email", identity.email], laneDir);
  if (!configuredEmail.ok) return fail(gitError(["config", "user.email", identity.email], laneDir, configuredEmail));
  return { ok: true, dir: laneDir };
}

/** Start a node branch from the up-to-date target branch inside the lane clone. */
export async function startNodeBranch(args: {
  hostRepo: string; laneDir: string; graph: string; node: string; target: string; runner?: GitRunner;
}): Promise<{ ok: true; branch: string; base: string } | ErrorResult> {
  const { hostRepo, laneDir, graph, node, target, runner = systemGitRunner } = args;
  const branch = `gv/${cleanRef(graph)}/n/${cleanRef(node)}`;
  const identity = await hostIdentity(hostRepo, runner);
  if (!("name" in identity)) return identity;
  const env = identityEnv(identity);
  const status = await runner(["status", "--porcelain"], laneDir);
  if (!status.ok) return fail(gitError(["status", "--porcelain"], laneDir, status));
  if (status.stdout.trim()) {
    return fail(`Lane clone ${laneDir} has uncommitted changes; cannot start ${branch}.`);
  }
  const fetched = await runner([
    "fetch", "origin", `+refs/heads/${cleanRef(target)}:refs/remotes/origin/${cleanRef(target)}`,
  ], laneDir);
  if (!fetched.ok) return fail(gitError(["fetch", "origin", target], laneDir, fetched));
  const base = await revParse(`origin/${cleanRef(target)}`, laneDir, runner);
  if (!base) return fail(`Target branch ${target} is missing in ${laneDir}.`);
  const reset = await runner(["reset", "--hard", `origin/${cleanRef(target)}`], laneDir, env);
  if (!reset.ok) return fail(gitError(["reset", "--hard", `origin/${cleanRef(target)}`], laneDir, reset));
  const checkout = await runner(["checkout", "-B", branch, base], laneDir, env);
  if (!checkout.ok) return fail(gitError(["checkout", "-B", branch, base], laneDir, checkout));
  return { ok: true, branch, base };
}

/** Stage and commit all lane changes with the user's identity. */
export async function commitAll(args: {
  laneDir: string; message: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string; changed: string[]; nothing: boolean } | ErrorResult> {
  const { laneDir, message, runner = systemGitRunner } = args;
  const name = await runner(["config", "--local", "user.name"], laneDir);
  const email = await runner(["config", "--local", "user.email"], laneDir);
  if (!name.ok || !name.stdout.trim() || !email.ok || !email.stdout.trim()) {
    return fail("git identity is not configured (set user.name and user.email)");
  }
  const staged = await runner(["add", "-A"], laneDir);
  if (!staged.ok) return fail(gitError(["add", "-A"], laneDir, staged));
  const quiet = await runner(["diff", "--cached", "--quiet"], laneDir);
  if (quiet.ok) return { ok: true, sha: "", changed: [], nothing: true };
  if (quiet.code !== 1) return fail(gitError(["diff", "--cached", "--quiet"], laneDir, quiet));
  const changedOut = await runner(["diff", "--cached", "--name-only", "-z"], laneDir);
  if (!changedOut.ok) return fail(gitError(["diff", "--cached", "--name-only", "-z"], laneDir, changedOut));
  const changed = changedOut.stdout.split("\0").filter(Boolean);
  const committed = await runner(["commit", "-m", message], laneDir);
  if (!committed.ok) return fail(gitError(["commit", "-m", message], laneDir, committed));
  const sha = await revParse("HEAD", laneDir, runner);
  if (!sha) return fail(`Cannot resolve HEAD after committing in ${laneDir}.`);
  return { ok: true, sha, changed, nothing: false };
}

/**
 * Fetch a node branch from its lane clone into the host repo and record it under a
 * durable `refs/graphview/...` ref. The graph name is taken from the branch name.
 */
export async function fetchToHost(args: {
  hostRepo: string; laneDir: string; branch: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string } | ErrorResult> {
  const { hostRepo, laneDir, branch, runner = systemGitRunner } = args;
  const ref = `refs/graphview/${cleanRef(branch)}`;
  const fetched = await runner(["fetch", laneDir, `${branch}:${ref}`], hostRepo);
  if (!fetched.ok) return fail(gitError(["fetch", laneDir, branch], hostRepo, fetched));
  // Also keep a real local branch so the GitHub backend can push it to origin.
  await runner(["fetch", laneDir, `${branch}:refs/heads/${cleanRef(branch)}`], hostRepo);
  const sha = await revParse(ref, hostRepo, runner);
  if (!sha) return fail(`Fetched branch ${branch} has no commit in ${hostRepo}.`);
  return { ok: true, sha };
}

/**
 * Merge a fetched node branch into a target branch on the host WITHOUT checking
 * out the target or touching the user's index/work tree. Fast-forward is a plain
 * ref update; a real merge commit is built with `merge-tree --write-tree` and
 * `commit-tree`. On conflict, a `MERGE_HEAD` pseudo-ref records the pending merge
 * so the next attempt resumes it rather than restarting.
 */
export async function mergeIntoTarget(args: {
  hostRepo: string; head: string; target: string; runner?: GitRunner;
}): Promise<
  | { ok: true; mode: "ff" | "merge"; sha: string }
  | { ok: false; conflicted: string[]; error: string }
> {
  const { hostRepo, head, target, runner = systemGitRunner } = args;
  const targetRef = `refs/heads/${cleanRef(target)}`;
  const pendingRef = `refs/graphview/pending/${cleanRef(target)}`;
  const pending = await runner(["rev-parse", "--verify", pendingRef], hostRepo);
  if (pending.ok && pending.stdout.trim()) {
    // The resolver has integrated the target into its node branch and re-submitted;
    // the current `head` argument is the authoritative merged result.
    return resumePendingMerge(hostRepo, target, targetRef, pendingRef, head, runner);
  }

  const targetSha = await revParse(target, hostRepo, runner);
  const headSha = await revParse(head, hostRepo, runner);
  if (!targetSha) return { ok: false, conflicted: [], error: `target branch ${target} does not exist` };
  if (!headSha) return { ok: false, conflicted: [], error: `head ${head} does not resolve to a commit` };

  const ancestor = await runner(["merge-base", "--is-ancestor", targetSha, headSha], hostRepo);
  if (ancestor.ok) {
    const updated = await runner(["update-ref", targetRef, headSha, targetSha], hostRepo);
    if (!updated.ok) return { ok: false, conflicted: [], error: gitError(["update-ref", targetRef, headSha, targetSha], hostRepo, updated) };
    return { ok: true, mode: "ff", sha: headSha };
  }

  const mergeTree = await runner(["merge-tree", "--write-tree", "--name-only", targetSha, headSha], hostRepo);
  if (!mergeTree.ok) {
    const treeLine = mergeTree.stdout.split("\n")[0]?.trim() ?? "";
    const conflicted = mergeTree.stdout.split("\n").slice(treeLine ? 1 : 0)
      .map((line) => line.trim()).filter(Boolean);
    await runner(["update-ref", pendingRef, headSha], hostRepo);
    return { ok: false, conflicted, error: `merge of ${head} into ${target} has conflicts` };
  }
  const tree = mergeTree.stdout.split("\n")[0]!.trim();
  const message = `Merge ${head} into ${target}`;
  const created = await runner(["commit-tree", tree, "-p", targetSha, "-p", headSha, "-m", message], hostRepo);
  if (!created.ok) return { ok: false, conflicted: [], error: gitError(["commit-tree"], hostRepo, created) };
  const sha = created.stdout.trim();
  const updated = await runner(["update-ref", targetRef, sha, targetSha], hostRepo);
  if (!updated.ok) return { ok: false, conflicted: [], error: gitError(["update-ref", targetRef, sha, targetSha], hostRepo, updated) };
  return { ok: true, mode: "merge", sha };
}

/**
 * After a conflict, the resolver integrates the target into the node branch and
 * retries. The pending merge is resumed by computing the merge of the recorded
 * MERGE_HEAD with the (now advanced) target.
 */
async function resumePendingMerge(
  hostRepo: string, target: string, targetRef: string, pendingRef: string, pendingHead: string, runner: GitRunner,
): Promise<
  | { ok: true; mode: "ff" | "merge"; sha: string }
  | { ok: false; conflicted: string[]; error: string }
> {
  const targetSha = await revParse(target, hostRepo, runner);
  if (!targetSha) return { ok: false, conflicted: [], error: `target branch ${target} does not exist` };
  const ancestor = await runner(["merge-base", "--is-ancestor", targetSha, pendingHead], hostRepo);
  if (ancestor.ok) {
    const updated = await runner(["update-ref", targetRef, pendingHead, targetSha], hostRepo);
    if (!updated.ok) return { ok: false, conflicted: [], error: gitError(["update-ref", targetRef, pendingHead, targetSha], hostRepo, updated) };
    await runner(["update-ref", "-d", pendingRef], hostRepo);
    return { ok: true, mode: "ff", sha: pendingHead };
  }
  const mergeTree = await runner(["merge-tree", "--write-tree", "--name-only", targetSha, pendingHead], hostRepo);
  if (!mergeTree.ok) {
    const treeLine = mergeTree.stdout.split("\n")[0]?.trim() ?? "";
    const conflicted = mergeTree.stdout.split("\n").slice(treeLine ? 1 : 0)
      .map((line) => line.trim()).filter(Boolean);
    return { ok: false, conflicted, error: `merge of ${pendingHead} into ${target} has conflicts` };
  }
  const tree = mergeTree.stdout.split("\n")[0]!.trim();
  const created = await runner(["commit-tree", tree, "-p", targetSha, "-p", pendingHead, "-m", `Merge ${pendingHead} into ${target}`], hostRepo);
  if (!created.ok) return { ok: false, conflicted: [], error: gitError(["commit-tree"], hostRepo, created) };
  const sha = created.stdout.trim();
  const updated = await runner(["update-ref", targetRef, sha, targetSha], hostRepo);
  if (!updated.ok) return { ok: false, conflicted: [], error: gitError(["update-ref", targetRef, sha, targetSha], hostRepo, updated) };
  // Resume state lives at pendingRef, not MERGE_HEAD: deleting the wrong ref leaves every
  // later merge of this target stuck in the resume path.
  await runner(["update-ref", "-d", pendingRef], hostRepo);
  return { ok: true, mode: "merge", sha };
}

/** Create a fork branch from a commit on the host, idempotently. */
export async function createForkBranch(args: {
  hostRepo: string; graph: string; root: string; from: string; runner?: GitRunner;
}): Promise<{ ok: true; branch: string; sha: string } | ErrorResult> {
  const { hostRepo, graph, root, from, runner = systemGitRunner } = args;
  const branch = `gv/${cleanRef(graph)}/f/${cleanRef(root)}`;
  const sha = await revParse(from, hostRepo, runner);
  if (!sha) return fail(`Cannot resolve ${from} to a commit in ${hostRepo}.`);
  if (await refExists(branch, hostRepo, runner)) {
    const existing = await revParse(branch, hostRepo, runner);
    return { ok: true, branch, sha: existing ?? sha };
  }
  const created = await runner(["branch", branch, sha], hostRepo);
  if (!created.ok) return fail(gitError(["branch", branch, sha], hostRepo, created));
  return { ok: true, branch, sha };
}

/** Merge all fork branches into a target in order, stopping at the first conflict. */
export async function mergeForkBranches(args: {
  hostRepo: string; target: string; branches: string[]; runner?: GitRunner;
}): Promise<
  | { ok: true; merged: string[]; sha: string }
  | { ok: false; merged: string[]; conflicted: string[]; error: string }
> {
  const { hostRepo, target, branches, runner = systemGitRunner } = args;
  const merged: string[] = [];
  for (const branch of branches) {
    const result = await mergeIntoTarget({ hostRepo, head: branch, target, runner });
    if (!result.ok) return { ok: false, merged, conflicted: result.conflicted, error: result.error };
    merged.push(branch);
  }
  const sha = await revParse(target, hostRepo, runner);
  return { ok: true, merged, sha: sha ?? "" };
}

/** Delete all graph-owned refs (branches and durable fetch refs) on the host. */
export async function deleteGraphBranches(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<{ ok: true; deleted: string[] } | ErrorResult> {
  const { hostRepo, graph, runner = systemGitRunner } = args;
  const name = cleanRef(graph);
  const deleted: string[] = [];
  for (const prefix of [`refs/heads/gv/${name}`, `refs/graphview/gv/${name}`]) {
    const listed = await runner(["for-each-ref", "--format=%(refname)", prefix], hostRepo);
    if (!listed.ok) return fail(gitError(["for-each-ref", "--format=%(refname)", prefix], hostRepo, listed));
    for (const ref of listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const removed = await runner(["update-ref", "-d", ref], hostRepo);
      if (!removed.ok) return fail(gitError(["update-ref", "-d", ref], hostRepo, removed));
      deleted.push(ref);
    }
  }
  return { ok: true, deleted };
}
