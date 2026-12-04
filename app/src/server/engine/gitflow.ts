// Engine-owned git operations. Lane clones commit locally and publish only via host-side fetch.
import { existsSync } from "node:fs";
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

/** Initialize a lane once, or attach without touching its index or working tree. */
export async function attachLaneClone(args: {
  hostRepo: string; laneDir: string; branch: string; from: string; runner: GitRunner; reattach?: boolean;
}): Promise<{ ok: true } | ErrorResult> {
  const { hostRepo, laneDir, branch, from, runner } = args;
  const current = await runner(["symbolic-ref", "--quiet", "--short", "HEAD"], laneDir);
  if (current.ok && current.stdout.trim() === branch) return { ok: true };
  // A crash can leave the clone initialized but the lane branch not yet checked out.
  // The marker is written only after initialization (before the first conversation).
  const marker = join(laneDir, ".git", "graphview-lane-ready");
  if (existsSync(marker) || (args.reattach && (current.ok || await revParse("HEAD", laneDir, runner))) || await refExists(branch, laneDir, runner))
    return fail(`Lane ${laneDir} is not on ${branch}; its working tree was left intact.`);
  const identity = await hostIdentity(hostRepo, runner);
  if (!("name" in identity)) return identity;
  const source = await revParse(`refs/heads/${branch}`, hostRepo, runner) ?? from;
  if (!current.ok && !await revParse("HEAD", laneDir, runner)) {
    await mkdir(laneDir, { recursive: true });
    const argv = ["clone", "--no-local", hostRepo, laneDir];
    const cloned = await runner(argv, hostRepo, identityEnv(identity));
    if (!cloned.ok) return fail(gitError(argv, hostRepo, cloned));
  }
  for (const argv of [
    ["remote", "set-url", "--push", "origin", "DISABLED"],
    ["config", "user.name", identity.name], ["config", "user.email", identity.email],
  ]) {
    const result = await runner(argv, laneDir);
    if (!result.ok) return fail(gitError(argv, laneDir, result));
  }
  try {
    const hooks = join(laneDir, ".git", "hooks");
    await mkdir(hooks, { recursive: true });
    const hook = join(hooks, "pre-push");
    await writeFile(hook, "#!/bin/sh\necho 'Graphview lane clones cannot push' >&2\nexit 1\n", { mode: 0o755 });
    await chmod(hook, 0o755);
  } catch (err) {
    return fail(`Cannot initialize lane metadata in ${laneDir}: ${(err as Error).message}`);
  }
  const argv = ["checkout", "--no-overwrite-ignore", "-b", branch, source];
  const checkout = await runner(argv, laneDir, identityEnv(identity));
  if (!checkout.ok) return fail(gitError(argv, laneDir, checkout));
  await writeFile(marker, branch).catch(() => {}); // the checked-out branch also protects replay
  return { ok: true };
}

export async function stashLane(dir: string, label: string, runner: GitRunner): Promise<{ ok: true; sha?: string } | ErrorResult> {
  const before = await revParse("refs/stash", dir, runner);
  const argv = ["stash", "push", "--include-untracked", "-m", label];
  const result = await runner(argv, dir);
  if (!result.ok) return fail(`${gitError(argv, dir, result)}. Start fresh did not discard the workspace.`);
  const sha = await revParse("refs/stash", dir, runner);
  return { ok: true, ...(sha && sha !== before ? { sha } : {}) };
}

/** Merge into a lane, leaving the working tree and MERGE_HEAD available to a resolver. */
export async function mergeInLane(dir: string, head: string, runner: GitRunner) {
  const pending = await revParse("MERGE_HEAD", dir, runner);
  if (!pending) {
    const fetched = await runner(["fetch", "origin", head], dir);
    if (!fetched.ok) return { ok: false as const, error: gitError(["fetch", "origin", head], dir, fetched), conflicted: [] as string[] };
    const argv = ["merge", "--no-edit", "--no-overwrite-ignore", "FETCH_HEAD"];
    const merged = await runner(argv, dir);
    if (merged.ok) return { ok: true as const };
    if (!await revParse("MERGE_HEAD", dir, runner)) return { ok: false as const, error: gitError(argv, dir, merged), conflicted: [] as string[] };
  }
  const files = await runner(["diff", "--name-only", "--diff-filter=U", "-z"], dir);
  return { ok: false as const, error: `Merge of ${head} has unresolved work in ${dir}.`, conflicted: files.stdout.split("\0").filter(Boolean) };
}

/** Advance a branch via its checkout if there is one, including linked worktrees. */
async function advanceBranch(repo: string, ref: string, before: string, sha: string, runner: GitRunner): Promise<TargetMerge> {
  if (before === sha) return { ok: true, sha };
  const listed = await runner(["worktree", "list", "--porcelain", "-z"], repo);
  if (!listed.ok) return fail(gitError(["worktree", "list"], repo, listed));
  for (const entry of listed.stdout.split("\0\0")) {
    const fields = entry.split("\0");
    if (!fields.includes(`branch ${ref}`)) continue;
    const cwd = fields.find((f) => f.startsWith("worktree "))!.slice(9);
    const state = await runner(["status", "--porcelain", "--untracked-files=no", "--", ".", ":(exclude,top).graph"], cwd);
    const current = await runner(["symbolic-ref", "--quiet", "HEAD"], cwd);
    if (!state.ok || state.stdout.trim() || current.stdout.trim() !== ref || await revParse("HEAD", cwd, runner) !== before)
      return fail(`Cannot fast-forward the checkout of ${ref} at ${cwd}: it is dirty, unavailable or moved. It was left intact.`);
    const argv = ["merge", "--ff-only", "--no-overwrite-ignore", sha];
    const updated = await runner(argv, cwd);
    return updated.ok ? { ok: true, sha } : fail(gitError(argv, cwd, updated));
  }
  if (await revParse(ref, repo, runner) !== before) return fail(`${ref} moved while preparing the merge.`);
  const gitDir = await runner(["rev-parse", "--absolute-git-dir"], repo);
  if (!gitDir.ok) return fail(gitError(["rev-parse", "--absolute-git-dir"], repo, gitDir));
  // Fetch's own checked-out-branch guard also covers rebase/bisect and a checkout made after our scan.
  const argv = ["fetch", "--no-write-fetch-head", "--no-tags", gitDir.stdout.replace(/\r?\n$/, ""), `${sha}:${ref}`];
  const updated = await runner(argv, repo);
  return updated.ok ? { ok: true, sha } : fail(gitError(argv, repo, updated));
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
  const merging = await revParse("MERGE_HEAD", laneDir, runner);
  if (quiet.ok && !merging) return { ok: true, sha: "", changed: [], nothing: true };
  if (!quiet.ok && quiet.code !== 1) return fail(gitError(["diff", "--cached", "--quiet"], laneDir, quiet));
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
  // Keep the durable fetch and the pushable branch in sync, even if Git rejects either update.
  const head = `refs/heads/${cleanRef(branch)}`;
  const argv = ["fetch", "--atomic", laneDir, `${head}:${ref}`, `${head}:${head}`];
  const fetched = await runner(argv, hostRepo);
  if (!fetched.ok) return fail(gitError(argv, hostRepo, fetched));
  const sha = await revParse(ref, hostRepo, runner);
  if (!sha) return fail(`Fetched branch ${branch} has no commit in ${hostRepo}.`);
  return { ok: true, sha };
}

/**
 * Merge a fetched node branch into a target branch on the host WITHOUT checking
 * out the target. If it is already checked out, update it through Git instead.
 * For divergent histories, build a merge commit without modifying either worktree.
 */
export async function mergeIntoTarget(args: {
  hostRepo: string; head: string; target: string; runner?: GitRunner;
}): Promise<
  | { ok: true; mode: "ff" | "merge"; sha: string }
  | { ok: false; conflicted: string[]; error: string }
> {
  const { hostRepo, head, target, runner = systemGitRunner } = args;
  const targetRef = `refs/heads/${cleanRef(target)}`;
  const targetSha = await revParse(targetRef, hostRepo, runner);
  const headSha = await revParse(head, hostRepo, runner);
  if (!targetSha) return { ok: false, conflicted: [], error: `target branch ${target} does not exist` };
  if (!headSha) return { ok: false, conflicted: [], error: `head ${head} does not resolve to a commit` };

  if ((await runner(["merge-base", "--is-ancestor", headSha, targetSha], hostRepo)).ok)
    return { ok: true, mode: "ff", sha: targetSha };
  const ancestor = await runner(["merge-base", "--is-ancestor", targetSha, headSha], hostRepo);
  if (ancestor.ok) {
    const updated = await advanceBranch(hostRepo, targetRef, targetSha, headSha, runner);
    return updated.ok ? { ...updated, mode: "ff" } : { ...updated, conflicted: [] };
  }
  const mergeTree = await runner(["merge-tree", "--write-tree", "--name-only", targetSha, headSha], hostRepo);
  if (!mergeTree.ok) {
    const treeLine = mergeTree.stdout.split("\n")[0]?.trim() ?? "";
    const conflicted = mergeTree.stdout.split("\n").slice(treeLine ? 1 : 0)
      .map((line) => line.trim()).filter(Boolean);
    return { ok: false, conflicted, error: `merge of ${head} into ${target} has conflicts` };
  }
  const tree = mergeTree.stdout.split("\n")[0]!.trim();
  const message = `Merge ${head} into ${target}`;
  const created = await runner(["commit-tree", tree, "-p", targetSha, "-p", headSha, "-m", message], hostRepo);
  if (!created.ok) return { ok: false, conflicted: [], error: gitError(["commit-tree"], hostRepo, created) };
  const sha = created.stdout.trim();
  const updated = await advanceBranch(hostRepo, targetRef, targetSha, sha, runner);
  return updated.ok ? { ...updated, mode: "merge" } : { ...updated, conflicted: [] };
}

type TargetMerge = { ok: true; sha: string; warning?: string } | { ok: false; error: string; conflicted?: string[] };
/** Fetch GitHub's base and advance only its local ref; never discard local commits. */
export async function syncRemoteBranch(args: {
  hostRepo: string; target: string; mergeCommit: string; runner?: GitRunner;
}): Promise<TargetMerge> {
  const { hostRepo, target, mergeCommit, runner = systemGitRunner } = args;
  const ref = `refs/heads/${cleanRef(target)}`;
  const remote = `refs/remotes/origin/${cleanRef(target)}`;
  const fetch = ["fetch", "origin", `${ref}:${remote}`];
  const fetched = await runner(fetch, hostRepo);
  if (!fetched.ok) return fail(gitError(fetch, hostRepo, fetched));
  const before = await revParse(ref, hostRepo, runner);
  const tip = await revParse(remote, hostRepo, runner);
  if (!before || !tip) return fail(`Cannot resolve local or remote base ${target} after fetching.`);
  const included = await runner(["merge-base", "--is-ancestor", mergeCommit, tip], hostRepo);
  if (!included.ok) return fail(`Fetched origin/${target} does not contain GitHub merge commit ${mergeCommit}.`);
  const advance = await runner(["merge-base", "--is-ancestor", before, tip], hostRepo);
  if (!advance.ok) {
    if (advance.code !== 1) return fail(gitError(["merge-base", "--is-ancestor", before, tip], hostRepo, advance));
    return { ok: true, sha: before, warning: `Local base ${target} diverged from origin/${target} and was not updated; local commits were left intact.` };
  }
  const updated = await advanceBranch(hostRepo, ref, before, tip, runner);
  return updated.ok ? updated : { ok: true, sha: tip, warning: `Merged on GitHub, but the local base was not updated. ${updated.error}` };
}

/** Delete all graph-owned refs (branches and durable fetch refs) on the host. */
export async function deleteGraphBranches(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<{ ok: true; deleted: string[] } | ErrorResult> {
  const { hostRepo, graph, runner = systemGitRunner } = args;
  const name = cleanRef(graph);
  const deleted: string[] = [];
  const warnings: string[] = [];
  for (const prefix of [`refs/heads/gv/${name}`, `refs/graphview/gv/${name}`]) {
    const listed = await runner(["for-each-ref", "--format=%(refname)", prefix], hostRepo);
    if (!listed.ok) return fail(gitError(["for-each-ref", "--format=%(refname)", prefix], hostRepo, listed));
    for (const ref of listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
      const removed = await runner(ref.startsWith("refs/heads/") ? ["branch", "-D", ref.slice(11)] : ["update-ref", "-d", ref], hostRepo);
      if (!removed.ok) warnings.push(`Kept ${ref}: ${removed.stderr.trim() || removed.stdout.trim()}`);
      else deleted.push(ref);
    }
  }
  return warnings.length ? fail(warnings.join("\n")) : { ok: true, deleted };
}
