// Engine-owned git operations. Lane clones commit locally and publish only via host-side fetch.
import { existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface GitResult { ok: boolean; code: number; stdout: string; stderr: string }
export type GitRunner = (args: string[], cwd: string, env?: NodeJS.ProcessEnv, opts?: { timeoutMs?: number; lane?: boolean }) => Promise<GitResult>;

/** Default runner: real git, with wrapped errors that include stderr. */
export const systemGitRunner: GitRunner = async (args, cwd, env = {}, opts = {}) => {
  // Bounded so a stalled transfer cannot hang the caller: clone 600s, fetch/push 300s, other (local) ops 120s.
  const timeoutMs = opts.timeoutMs ?? (args[0] === "clone" ? 600_000 : args[0] === "fetch" || args[0] === "push" ? 300_000 : 120_000);
  // Lane clones are agent-writable, so their .git/config/hooks must not execute host-side:
  // /dev/null as hooksPath makes git look up /dev/null/<hook> and find nothing executable.
  // Host-repo invocations keep their argv (and credential helpers) unchanged.
  const laneArgs = opts.lane
    ? ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.pager=cat", "-c", "credential.helper=", ...args]
    : args;
  try {
    const { stdout, stderr } = await execFileAsync("git", laneArgs, {
      cwd,
      env: { ...process.env, ...env, ...(opts.lane ? { GIT_TERMINAL_PROMPT: "0" } : {}) },
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err: any) {
    return {
      ok: false,
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      // No AbortSignal is passed here, so a killed child means the timeout fired.
      stderr: String(err?.stderr ?? "") || (err?.killed ? `timed out after ${timeoutMs}ms` : ""),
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

/**
 * Lane clones are agent-writable, so their .git/config can plant executors that engine
 * lane ops run host-side (filter drivers via .gitattributes, merge/diff drivers,
 * core.sshCommand, credential helpers, include.path inclusions, remote transports).
 * Scrub the lane-local config (deny-list; `--local` so global/host config is untouched
 * and included files are not enumerated — removing the include.* keys disables them).
 * hooksPath/fsmonitor are rewritten to neutral values so the file itself stays safe.
 * Residual risk: denylist drift — a new executor-bearing key needs adding here.
 * Returns an ErrorResult on any real failure so callers fail loudly, never unsanitised.
 */
async function scrubLaneConfig(dir: string, runner: GitRunner): Promise<ErrorResult | null> {
  const listed = await runner(["config", "--local", "--get-regexp", ".*"], dir, undefined, { lane: true });
  if (!listed.ok && listed.code !== 1) return fail(gitError(["config", "--get-regexp"], dir, listed)); // 1 = no local keys
  const sections = new Set<string>();
  const unsets = new Set<string>();
  const sectionOf = (key: string) => key.slice(0, key.lastIndexOf("."));
  for (const line of listed.stdout.split("\n")) {
    const key = line.split(/\s/, 1)[0]?.trim();
    if (!key) continue;
    const lower = key.toLowerCase();
    if (lower === "core.hookspath" || lower === "core.fsmonitor") continue; // rewritten neutral below
    if (/^core\.(sshcommand|gitproxy|editor|attributesfile)$/.test(lower)) unsets.add(key);
    else if (/^filter\./.test(lower) || /^(include|includeif)\./.test(lower) || /^credential\./.test(lower) || /^protocol\./.test(lower)) sections.add(sectionOf(key));
    else if (lower === "diff.external" || /^merge\..*\.driver$/.test(lower) || /^diff\..*\.textconv$/.test(lower) || /^remote\..*\.(uploadpack|receivepack|promisor|proxy)$/.test(lower)) unsets.add(key);
  }
  // Include sections first so included keys stop applying before the rest are removed.
  for (const section of [...sections].sort((a, b) => Number(/^include/i.test(b)) - Number(/^include/i.test(a)))) {
    const argv = ["config", "--local", "--remove-section", section];
    const removed = await runner(argv, dir, undefined, { lane: true });
    if (!removed.ok && !/no such section/i.test(removed.stderr)) return fail(gitError(argv, dir, removed));
  }
  for (const key of unsets) {
    const argv = ["config", "--local", "--unset-all", key];
    const removed = await runner(argv, dir, undefined, { lane: true });
    if (!removed.ok && removed.code !== 5) return fail(gitError(argv, dir, removed)); // 5 = key already gone
  }
  for (const argv of [["config", "--local", "core.hooksPath", "/dev/null"], ["config", "--local", "core.fsmonitor", "false"]]) {
    const written = await runner(argv, dir, undefined, { lane: true });
    if (!written.ok) return fail(gitError(argv, dir, written));
  }
  return null;
}

async function refExists(ref: string, cwd: string, runner: GitRunner, lane = false): Promise<boolean> {
  const result = await runner(["show-ref", "--verify", "--quiet", `refs/heads/${cleanRef(ref)}`], cwd, undefined, lane ? { lane: true } : undefined);
  return result.ok;
}

async function revParse(ref: string, cwd: string, runner: GitRunner, lane = false): Promise<string | null> {
  const result = await runner(["rev-parse", "--verify", `${ref}^{commit}`], cwd, undefined, lane ? { lane: true } : undefined);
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
  if (!created.ok) {
    // Two Run starts can race between the check above and this create; losing the
    // race is fine as long as the other starter's branch is now there.
    const existing = await revParse(branch, hostRepo, runner);
    if (existing) return { ok: true, branch, head: existing, created: false, dirty };
    return fail(gitError(["branch", branch, head], hostRepo, created));
  }
  return { ok: true, branch, head, created: true, dirty };
}

/** Create or reset a child graph's lane branch at an accepted source tip. */
export async function ensureGraphBranchAt(args: {
  hostRepo: string; graph: string; sha: string; runner?: GitRunner;
}): Promise<{ ok: true; branch: string } | ErrorResult> {
  const { hostRepo, graph, sha, runner = systemGitRunner } = args;
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return fail("branch tip is not a valid commit id");
  const branch = `gv/${cleanRef(graph)}/main`;
  const result = await runner(["branch", "--force", branch, sha], hostRepo);
  return result.ok ? { ok: true, branch } : fail(gitError(["branch", "--force", branch, sha], hostRepo, result));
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
  const current = await runner(["symbolic-ref", "--quiet", "--short", "HEAD"], laneDir, undefined, { lane: true });
  if (current.ok && current.stdout.trim() === branch) {
    const scrubbed = await scrubLaneConfig(laneDir, runner);
    return scrubbed ?? { ok: true };
  }
  // A crash can leave the clone initialized but the lane branch not yet checked out.
  // The marker is written only after initialization (before the first conversation).
  const marker = join(laneDir, ".git", "graphview-lane-ready");
  if (existsSync(marker) || (args.reattach && (current.ok || await revParse("HEAD", laneDir, runner, true))) || await refExists(branch, laneDir, runner, true))
    return fail(`Lane ${laneDir} is not on ${branch}; its working tree was left intact.`);
  const identity = await hostIdentity(hostRepo, runner);
  if (!("name" in identity)) return identity;
  const source = await revParse(`refs/heads/${branch}`, hostRepo, runner) ?? from;
  if (!current.ok && !await revParse("HEAD", laneDir, runner, true)) {
    await mkdir(laneDir, { recursive: true });
    const argv = ["clone", "--no-local", hostRepo, laneDir];
    const cloned = await runner(argv, hostRepo, identityEnv(identity), { timeoutMs: 600_000 });
    if (!cloned.ok) return fail(gitError(argv, hostRepo, cloned));
  }
  for (const argv of [
    ["remote", "set-url", "--push", "origin", "DISABLED"],
    ["config", "user.name", identity.name], ["config", "user.email", identity.email],
  ]) {
    const result = await runner(argv, laneDir, undefined, { lane: true });
    if (!result.ok) return fail(gitError(argv, laneDir, result));
  }
  const scrubbed = await scrubLaneConfig(laneDir, runner);
  if (scrubbed) return scrubbed;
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
  const checkout = await runner(argv, laneDir, identityEnv(identity), { lane: true });
  if (!checkout.ok) return fail(gitError(argv, laneDir, checkout));
  const scrubbedAfterCheckout = await scrubLaneConfig(laneDir, runner);
  if (scrubbedAfterCheckout) return scrubbedAfterCheckout;
  await writeFile(marker, branch).catch(() => {}); // the checked-out branch also protects replay
  return { ok: true };
}

export async function stashLane(dir: string, label: string, runner: GitRunner): Promise<{ ok: true; sha?: string } | ErrorResult> {
  const scrubbed = await scrubLaneConfig(dir, runner);
  if (scrubbed) return scrubbed;
  const before = await revParse("refs/stash", dir, runner, true);
  const argv = ["stash", "push", "--include-untracked", "-m", label];
  const result = await runner(argv, dir, undefined, { lane: true });
  if (!result.ok) return fail(`${gitError(argv, dir, result)}. Start fresh did not discard the workspace.`);
  const sha = await revParse("refs/stash", dir, runner, true);
  return { ok: true, ...(sha && sha !== before ? { sha } : {}) };
}

/** Merge into a lane, leaving the working tree and MERGE_HEAD available to a resolver. */
export async function mergeInLane(dir: string, head: string, runner: GitRunner) {
  const scrubbed = await scrubLaneConfig(dir, runner);
  if (scrubbed) return { ok: false as const, error: scrubbed.error, conflicted: [] as string[] };
  const pending = await revParse("MERGE_HEAD", dir, runner, true);
  if (!pending) {
    const fetched = await runner(["fetch", "origin", head], dir, undefined, { timeoutMs: 300_000, lane: true });
    if (!fetched.ok) return { ok: false as const, error: gitError(["fetch", "origin", head], dir, fetched), conflicted: [] as string[] };
    const argv = ["merge", "--no-edit", "--no-overwrite-ignore", "FETCH_HEAD"];
    const merged = await runner(argv, dir, undefined, { lane: true });
    if (merged.ok) return { ok: true as const };
    if (!await revParse("MERGE_HEAD", dir, runner, true)) return { ok: false as const, error: gitError(argv, dir, merged), conflicted: [] as string[] };
  }
  const files = await runner(["diff", "--name-only", "--diff-filter=U", "-z"], dir, undefined, { lane: true });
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
  const updated = await runner(argv, repo, undefined, { timeoutMs: 300_000 });
  return updated.ok ? { ok: true, sha } : fail(gitError(argv, repo, updated));
}

/** Stage and commit all lane changes with the user's identity. */
export async function commitAll(args: {
  laneDir: string; message: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string; changed: string[]; nothing: boolean } | ErrorResult> {
  const { laneDir, message, runner = systemGitRunner } = args;
  const scrubbed = await scrubLaneConfig(laneDir, runner);
  if (scrubbed) return scrubbed;
  const name = await runner(["config", "--local", "user.name"], laneDir, undefined, { lane: true });
  const email = await runner(["config", "--local", "user.email"], laneDir, undefined, { lane: true });
  if (!name.ok || !name.stdout.trim() || !email.ok || !email.stdout.trim()) {
    return fail("git identity is not configured (set user.name and user.email)");
  }
  const staged = await runner(["add", "-A"], laneDir, undefined, { lane: true });
  if (!staged.ok) return fail(gitError(["add", "-A"], laneDir, staged));
  const quiet = await runner(["diff", "--cached", "--quiet"], laneDir, undefined, { lane: true });
  const merging = await revParse("MERGE_HEAD", laneDir, runner, true);
  if (quiet.ok && !merging) return { ok: true, sha: "", changed: [], nothing: true };
  if (!quiet.ok && quiet.code !== 1) return fail(gitError(["diff", "--cached", "--quiet"], laneDir, quiet));
  const changedOut = await runner(["diff", "--cached", "--name-only", "-z"], laneDir, undefined, { lane: true });
  if (!changedOut.ok) return fail(gitError(["diff", "--cached", "--name-only", "-z"], laneDir, changedOut));
  const changed = changedOut.stdout.split("\0").filter(Boolean);
  const committed = await runner(["commit", "-m", message], laneDir, undefined, { lane: true });
  if (!committed.ok) return fail(gitError(["commit", "-m", message], laneDir, committed));
  const sha = await revParse("HEAD", laneDir, runner, true);
  if (!sha) return fail(`Cannot resolve HEAD after committing in ${laneDir}.`);
  return { ok: true, sha, changed, nothing: false };
}

/**
 * Create a checkpoint commit object from the lane tree WITHOUT touching the
 * real index, worktree or HEAD: a temporary index (GIT_INDEX_FILE in the git
 * dir) seeded from HEAD, `git add -A`, then `git write-tree` + `commit-tree`.
 * The tree therefore captures tracked changes AND untracked (non-ignored)
 * files, so a later rewindLane restores a faithful snapshot instead of
 * `clean -fd`-deleting files that predated the attempt. Ignored files stay
 * out (add -A respects ignore rules), matching clean's keep-ignored rule.
 * A tree identical to HEAD's records HEAD. The created commit is dangling
 * (unreachable) until a rewind references it — a later `git gc` may prune
 * it; v1 accepts that lifetime bound.
 */
export async function createCheckpointCommit(args: {
  laneDir: string; message: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string } | ErrorResult> {
  const { laneDir, message, runner = systemGitRunner } = args;
  const scrubbed = await scrubLaneConfig(laneDir, runner);
  if (scrubbed) return scrubbed;
  const name = await runner(["config", "--local", "user.name"], laneDir, undefined, { lane: true });
  const email = await runner(["config", "--local", "user.email"], laneDir, undefined, { lane: true });
  if (!name.ok || !name.stdout.trim() || !email.ok || !email.stdout.trim()) {
    return fail("git identity is not configured (set user.name and user.email)");
  }
  const head = await revParse("HEAD", laneDir, runner, true);
  if (!head) return fail(`Cannot resolve HEAD in ${laneDir}.`);
  const gitDir = await runner(["rev-parse", "--absolute-git-dir"], laneDir, undefined, { lane: true });
  if (!gitDir.ok || !gitDir.stdout.trim()) return fail(gitError(["rev-parse", "--absolute-git-dir"], laneDir, gitDir));
  const indexFile = join(gitDir.stdout.trim(), `graphview-checkpoint-index-${randomUUID()}`);
  const env = { GIT_INDEX_FILE: indexFile };
  try {
    for (const argv of [["read-tree", head], ["add", "-A"]] as const) {
      const result = await runner([...argv], laneDir, env, { lane: true });
      if (!result.ok) return fail(gitError([...argv], laneDir, result));
    }
    const treeResult = await runner(["write-tree"], laneDir, env, { lane: true });
    if (!treeResult.ok) return fail(gitError(["write-tree"], laneDir, treeResult));
    const tree = treeResult.stdout.trim();
    if (!tree) return fail(`Cannot create checkpoint tree in ${laneDir}.`);
    const headTree = await runner(["rev-parse", `${head}^{tree}`], laneDir, undefined, { lane: true });
    if (!headTree.ok) return fail(gitError(["rev-parse", `${head}^{tree}`], laneDir, headTree));
    if (tree === headTree.stdout.trim()) return { ok: true, sha: head };
    const argv = ["commit-tree", tree, "-p", head, "-m", message];
    const created = await runner(argv, laneDir, undefined, { lane: true });
    if (!created.ok) return fail(gitError(argv, laneDir, created));
    const sha = created.stdout.trim();
    if (!sha) return fail(`Cannot create checkpoint commit in ${laneDir}.`);
    return { ok: true, sha };
  } finally {
    await rm(indexFile, { force: true }).catch(() => {});
    await rm(`${indexFile}.lock`, { force: true }).catch(() => {});
  }
}

/**
 * Rewind a lane worktree to a checkpoint commit: reset --hard, then clean -fd.
 * Files untracked at checkpoint time are in the checkpoint tree, so reset
 * restores them; untracked files created since are deleted. Ignored files
 * (e.g. node_modules installed in the clone) survive, so a retry does not
 * pay a reinstall. Lane-sanitised like every other lane op here (config
 * scrubbed first, lane runner flags).
 */
export async function rewindLane(args: {
  laneDir: string; sha: string; runner?: GitRunner;
}): Promise<{ ok: true; sha: string } | ErrorResult> {
  const { laneDir, sha, runner = systemGitRunner } = args;
  const scrubbed = await scrubLaneConfig(laneDir, runner);
  if (scrubbed) return scrubbed;
  const target = await revParse(sha, laneDir, runner, true);
  if (!target) return fail(`Checkpoint ${sha} does not resolve to a commit in ${laneDir}.`);
  const resetArgv = ["reset", "--hard", target];
  const reset = await runner(resetArgv, laneDir, undefined, { lane: true });
  if (!reset.ok) return fail(gitError(resetArgv, laneDir, reset));
  const cleanArgv = ["clean", "-fd"];
  const cleaned = await runner(cleanArgv, laneDir, undefined, { lane: true });
  if (!cleaned.ok) return fail(gitError(cleanArgv, laneDir, cleaned));
  return { ok: true, sha: target };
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
  const fetched = await runner(argv, hostRepo, undefined, { timeoutMs: 300_000 });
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
  const fetched = await runner(fetch, hostRepo, undefined, { timeoutMs: 300_000 });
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

/** Run refs live under refs/graphview/runs/<graph>/..., outside every cleanup prefix deleteGraphBranches touches. */
export const runRefPrefix = (graph: string): string => `refs/graphview/runs/${cleanRef(graph)}/`;

/** Materialization pins: refs/graphview/cache/<graph>/<node>/<inputFp[0:16]> -> accepted commit. */
export const cacheRefPrefix = (graph: string): string => `refs/graphview/cache/${cleanRef(graph)}/`;

const cacheRef = (graph: string, node: string, inputFp: string): string =>
  `${cacheRefPrefix(graph)}${cleanRef(node)}/${inputFp.slice(0, 16)}`;

/**
 * Pin an accepted commit under its graph/node/input fingerprint so GC cannot prune it while a record
 * may still restore it. Best-effort by contract: a failed pin only means the record never restores.
 */
export async function pinMaterialization(args: {
  hostRepo: string; graph: string; node: string; inputFp: string; commit: string; runner?: GitRunner;
}): Promise<{ ok: true; ref: string } | ErrorResult> {
  const { hostRepo, graph, node, inputFp, commit, runner = systemGitRunner } = args;
  if (!/^[0-9a-f]{40,64}$/.test(commit)) return fail(`pinMaterialization: commit ${JSON.stringify(commit)} is not a hex commit id`);
  if (!/^[0-9a-f]{16,64}$/.test(inputFp)) return fail(`pinMaterialization: input fingerprint is not a hex digest`);
  const ref = cacheRef(graph, node, inputFp);
  const set = await runner(["update-ref", ref, commit], hostRepo);
  if (!set.ok) return fail(gitError(["update-ref", ref], hostRepo, set));
  return { ok: true, ref };
}

/** The commit pinned for this node and input fingerprint, or null when there is no pin. */
export async function readMaterialization(args: {
  hostRepo: string; graph: string; node: string; inputFp: string; runner?: GitRunner;
}): Promise<string | null> {
  const { hostRepo, graph, node, inputFp, runner = systemGitRunner } = args;
  const out = await runner(["rev-parse", "--verify", "--quiet", cacheRef(graph, node, inputFp)], hostRepo);
  return out.ok ? out.stdout.trim() || null : null;
}

/** Delete every materialization pin of one graph (finish/reset/forget: pins die with the run). */
export async function pruneCacheRefs(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<{ ok: true; deleted: string[] } | ErrorResult> {
  const { hostRepo, graph, runner = systemGitRunner } = args;
  const prefix = cacheRefPrefix(graph);
  const listed = await runner(["for-each-ref", "--format=%(refname)", prefix], hostRepo);
  if (!listed.ok) return fail(gitError(["for-each-ref", "--format=%(refname)", prefix], hostRepo, listed));
  const deleted: string[] = [];
  const warnings: string[] = [];
  for (const ref of listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const removed = await runner(["update-ref", "-d", ref], hostRepo);
    if (removed.ok) deleted.push(ref);
    else warnings.push(`Kept ${ref}: ${removed.stderr.trim() || removed.stdout.trim()}`);
  }
  return warnings.length ? fail(warnings.join("\n")) : { ok: true, deleted };
}

export interface RunRef { graph: string; runId: string; node: string; ref: string }

/** Every preserved run ref of one graph, oldest ref name first (callers order by their own rule). */
export async function listRunRefs(hostRepo: string, graph: string, runner: GitRunner = systemGitRunner): Promise<RunRef[]> {
  const prefix = runRefPrefix(graph);
  const listed = await runner(["for-each-ref", "--format=%(refname)", prefix], hostRepo);
  if (!listed.ok) throw new Error(gitError(["for-each-ref"], hostRepo, listed));
  return listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean).flatMap((ref) => {
    const rest = ref.slice(prefix.length).split("/");
    return rest.length === 2 ? [{ graph: cleanRef(graph), runId: rest[0]!, node: rest[1]!, ref }] : [];
  });
}

/**
 * Preserve one accepted node tree under refs/graphview/runs/<graph>/<runId>/<node>.
 * Ids are validated here (they become ref path segments): a bad id is an error, never a ref.
 * Best-effort by contract: the caller turns a failure into a run note, never a failed submit.
 */
export async function preserveRef(args: {
  hostRepo: string; graph: string; runId: string; node: string; sha: string; runner?: GitRunner;
}): Promise<{ ok: true; ref: string } | ErrorResult> {
  const { hostRepo, graph, runId, node, sha, runner = systemGitRunner } = args;
  if (!/^[0-9a-f]{40,64}$/.test(sha)) return fail(`preserveRef: sha ${JSON.stringify(sha)} is not a hex commit id`);
  const ref = `${runRefPrefix(graph)}${cleanRef(runId)}/${cleanRef(node)}`;
  const set = await runner(["update-ref", ref, sha], hostRepo);
  if (!set.ok) return fail(gitError(["update-ref", ref], hostRepo, set));
  return { ok: true, ref };
}

/** Delete every preserved run ref of one graph (graph delete). */
export async function pruneRunRefs(args: {
  hostRepo: string; graph: string; runner?: GitRunner;
}): Promise<{ ok: true; deleted: string[] } | ErrorResult> {
  const { hostRepo, graph, runner = systemGitRunner } = args;
  const prefix = runRefPrefix(graph);
  const listed = await runner(["for-each-ref", "--format=%(refname)", prefix], hostRepo);
  if (!listed.ok) return fail(gitError(["for-each-ref"], hostRepo, listed));
  const deleted: string[] = [];
  const warnings: string[] = [];
  for (const ref of listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) {
    const removed = await runner(["update-ref", "-d", ref], hostRepo);
    if (removed.ok) deleted.push(ref);
    else warnings.push(`Kept ${ref}: ${removed.stderr.trim() || removed.stdout.trim()}`);
  }
  return warnings.length ? fail(warnings.join("\n")) : { ok: true, deleted };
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
