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
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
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

export async function verifyBranchTip(hostRepo: string, branch: string, sha: string, runner: GitRunner): Promise<string | null> {
  const ref = `refs/heads/${cleanRef(branch)}`;
  const actual = await revParse(ref, hostRepo, runner);
  return actual === sha ? null : `Stale node branch ${ref}: expected saved lane commit ${sha}, found ${actual ?? "no commit"}.`;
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
 * clones stash uncommitted work before fetching/resetting.
 */
export async function createLaneClone(args: {
  hostRepo: string; laneDir: string; branch: string; runner?: GitRunner; expectedSha?: string;
}): Promise<{ ok: true; dir: string } | ErrorResult> {
  const { hostRepo, laneDir, branch, runner = systemGitRunner, expectedSha } = args;
  const source = expectedSha ?? `origin/${branch}`;
  const identity = await hostIdentity(hostRepo, runner);
  if (!("name" in identity)) return identity;

  const existing = await runner(["rev-parse", "--is-inside-work-tree"], laneDir);
  if (existing.ok && existing.stdout.trim() === "true") {
    const statusArgs = ["status", "--porcelain", "--untracked-files=normal"];
    const status = await runner(statusArgs, laneDir);
    if (!status.ok) return fail(gitError(statusArgs, laneDir, status));
    if (status.stdout.trim()) {
      const stash = ["stash", "push", "-u", "-m", "graphview leftovers"];
      const saved = await runner(stash, laneDir, identityEnv(identity));
      if (!saved.ok) return fail(gitError(stash, laneDir, saved));
    }
    const fetched = await runner([
      "fetch", "origin", `+refs/heads/${cleanRef(branch)}:refs/remotes/origin/${cleanRef(branch)}`,
    ], laneDir);
    if (!fetched.ok) return fail(gitError(["fetch", "origin", branch], laneDir, fetched));
    const reset = await runner(["reset", "--hard", source], laneDir, identityEnv(identity));
    if (!reset.ok) return fail(gitError(["reset", "--hard", source], laneDir, reset));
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

  const checkArgs = ["checkout", "-B", branch, source];
  const checkout = await runner(checkArgs, laneDir, identityEnv(identity));
  if (!checkout.ok) {
    if (expectedSha) return fail(gitError(checkArgs, laneDir, checkout));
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

  const targetSha = await revParse(targetRef, hostRepo, runner);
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

type TargetMerge = { ok: true; sha: string; warning?: string } | { ok: false; error: string; conflicted?: string[] };
export type CheckoutRecovery = { before: string; label: string };

/** Preserve the checked-out base's work while a milestone updates its ref. */
export async function mergeWithCheckout(args: {
  hostRepo: string; target: string; merge: () => Promise<TargetMerge>; runner?: GitRunner;
  recovery?: CheckoutRecovery; saveRecovery?: (recovery: CheckoutRecovery | undefined) => Promise<void>; stashLabel?: string;
  confirmMerged?: (sha: string) => Promise<boolean>;
}): Promise<TargetMerge> {
  const { hostRepo, target, merge, runner = systemGitRunner } = args;
  const git = (argv: string[]) => runner(argv, hostRepo);
  const ref = `refs/heads/${cleanRef(target)}`;
  const symbolic = ["symbolic-ref", "--quiet", "HEAD"];
  const label = args.recovery?.label ?? args.stashLabel ?? `graphview milestone ${target}`;
  let stash: { selector: string; sha: string } | undefined;
  const findStash = async () => {
    const list = ["stash", "list", "--format=%gd%x09%H%x09%gs"];
    const entries = await git(list);
    if (!entries.ok) throw new Error(gitError(list, hostRepo, entries));
    return entries.stdout.split("\n").map((line) => line.split("\t"))
      .filter(([, , subject]) => subject?.endsWith(`: ${label}`))
      .map(([selector, sha]) => ({ selector: selector!, sha: sha! }));
  };
  const savedAt = () => stash ? ` Your changes remain in ${stash.selector} ("${label}", ${stash.sha}).` : "";
  const inProgress = async () => {
    const paths = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"];
    const argv = ["rev-parse", "--path-format=absolute", ...paths.flatMap((path) => ["--git-path", path])];
    const locations = await git(argv);
    if (!locations.ok) return gitError(argv, hostRepo, locations);
    for (const [index, path] of locations.stdout.trimEnd().split("\n").entries()) {
      try { await stat(path); return `a user Git operation is in progress (${paths[index]})`; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") return `cannot check Git operation state: ${(err as Error).message}`;
      }
    }
  };
  if (args.recovery) {
    try { [stash] = await findStash(); }
    catch (err) { return fail(`${(err as Error).message}. Check for stash "${label}".`); }
  }
  const blocked = await inProgress();
  if (blocked) return fail(`Merge skipped: ${blocked}.${savedAt()}`);
  const current = await git(symbolic);
  if (!current.ok && current.code !== 1) return fail(`${gitError(symbolic, hostRepo, current)}.${savedAt()}`);
  if (!current.ok || current.stdout.trim() !== ref) {
    if (stash) return fail(`Merge recovery skipped: the checkout is no longer on ${target}.${savedAt()}`);
    return merge();
  }
  const currentSha = await revParse(ref, hostRepo, runner);
  if (!currentSha) return fail(`Cannot resolve checked-out base ${target}.${savedAt()}`);
  const before = args.recovery?.before ?? currentSha;

  const userPaths = ["--", ":(top)", ":(exclude).graph"];
  const graphPaths = ["--", ":(literal).graph"];
  const statusArgs = ["status", "--porcelain", "--untracked-files=normal", ...userPaths];
  const applyUserDiff = async (from: string, to: string, destination: "--index" | "--cached"): Promise<string | undefined> => {
    const diff = ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", "--no-renames", from, to, ...userPaths];
    const patch = await git(diff);
    if (!patch.ok) return gitError(diff, hostRepo, patch);
    if (!patch.stdout) return;
    // Apply from the root so a nested project still refreshes files outside its directory.
    const rootArgs = ["rev-parse", "--show-toplevel"];
    const root = await git(rootArgs);
    if (!root.ok) return gitError(rootArgs, hostRepo, root);
    const dir = await mkdtemp(join(tmpdir(), "graphview-checkout-"));
    try {
      const file = join(dir, "changes.patch");
      await writeFile(file, patch.stdout, { mode: 0o600 });
      const apply = ["apply", destination, "--whitespace=nowarn", file];
      const applied = await runner(apply, root.stdout.trimEnd());
      if (!applied.ok) return gitError(apply, hostRepo, applied);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  if (!args.recovery) await args.saveRecovery?.({ before, label });
  if (!stash && currentSha === before) {
    const status = await git(statusArgs);
    if (!status.ok) return fail(gitError(statusArgs, hostRepo, status));
    if (status.stdout.trim()) {
      const previous = await revParse("refs/stash", hostRepo, runner);
      const push = ["stash", "push", "-u", "-m", label, ...userPaths];
      const saved = await git(push);
      if (!saved.ok) return fail(`${gitError(push, hostRepo, saved)}. Check git stash list for "${label}".`);
      try { stash = (await findStash()).find((entry) => entry.sha !== previous); }
      catch (err) { return fail(`${(err as Error).message}. Check for stash "${label}".`); }
      if (!stash) return fail(`Could not save the checkout in a new "${label}" stash; merge not attempted.`);
    }
  }
  const onTarget = async (sha: string) => {
    const branch = await git(symbolic);
    return branch.ok && branch.stdout.trim() === ref && await revParse(ref, hostRepo, runner) === sha;
  };
  const restore = async (sha: string): Promise<string | undefined> => {
    if (!stash) return;
    if (!await onTarget(sha)) return `The checkout changed during the merge.${savedAt()}`;
    const blocked = await inProgress();
    if (blocked) return `Stash restoration skipped: ${blocked}.${savedAt()}`;
    const oid = stash.sha;
    try {
      const entry = (await findStash()).find((item) => item.sha === oid);
      if (!entry) return `Could not find the saved checkout in git stash list.${savedAt()}`;
      stash = entry;
    } catch (err) { return `${(err as Error).message}.${savedAt()}`; }
    const stagedGraphArgs = ["diff", "--quiet", `${stash.sha}^1`, `${stash.sha}^2`, ...graphPaths];
    const stagedGraph = await git(stagedGraphArgs);
    if (!stagedGraph.ok && stagedGraph.code !== 1) return `${gitError(stagedGraphArgs, hostRepo, stagedGraph)}.${savedAt()}`;
    const restoreArgs = stagedGraph.code === 1 ? ["stash", "apply", stash.sha] : ["stash", "pop", "--index", stash.selector];
    const restored = await git(restoreArgs);
    if (!restored.ok) return `Could not restore uncommitted changes: ${gitError(restoreArgs, hostRepo, restored)}.${savedAt()}`;
    if (stagedGraph.code === 1) {
      // A path-limited stash still records the full index. Restore only the user's staged changes.
      const error = await applyUserDiff(`${stash.sha}^1`, `${stash.sha}^2`, "--cached");
      if (error) return `Could not restore staged changes: ${error}.${savedAt()}`;
      const drop = ["stash", "drop", stash.selector];
      const dropped = await git(drop);
      if (!dropped.ok) return `${gitError(drop, hostRepo, dropped)}.${savedAt()}`;
    }
  };

  const recoveringMovedRef = Boolean(args.recovery && currentSha !== before);
  let merged: TargetMerge;
  if (recoveringMovedRef) {
    // Don't repeat a merge against a moved ref. Only resume the checkout if it contains the approved merge.
    if (!await args.confirmMerged?.(currentSha)) {
      return fail(`Merge recovery stopped: ${target} moved from ${before} to ${currentSha}; the checkout was left alone.${savedAt()}`);
    }
    merged = { ok: true, sha: currentSha };
  } else {
    try { merged = await merge(); }
    catch (err) { merged = fail((err as Error).message); }
  }
  if (!merged.ok) {
    const warning = await restore(before);
    if (!warning) await args.saveRecovery?.(undefined);
    return warning ? { ...merged, error: `${merged.error}\n${warning}` } : merged;
  }
  const restored = async () => {
    const warning = await restore(merged.sha);
    return { ...merged, warning: [merged.warning, warning].filter(Boolean).join("\n") || undefined };
  };
  if (merged.sha === before || (recoveringMovedRef && (await git(["diff-index", "--quiet", merged.sha, ...userPaths])).ok)) return restored();
  const skipped = (why: string): TargetMerge => ({ ...merged, warning: `Merged ${target}, but did not update the checkout: ${why}.${savedAt()}` });

  // Compare against the OLD index/worktree because the branch ref already points at the merge.
  const tracked = ["diff-index", "--quiet", before, ...userPaths];
  const unchanged = await git(tracked);
  if (!unchanged.ok) return skipped(unchanged.code === 1 ? "tracked files changed during the merge" : gitError(tracked, hostRepo, unchanged));
  // Git's checkout machinery can overwrite ignored files when the merge adds a path.
  const addedArgs = ["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", before, merged.sha, ...userPaths];
  const added = await git(addedArgs);
  if (!added.ok) return skipped(gitError(addedArgs, hostRepo, added));
  if (added.stdout) {
    const othersArgs = ["ls-files", "--others", "--directory", "-z"];
    const others = await git(othersArgs);
    if (!others.ok) return skipped(gitError(othersArgs, hostRepo, others));
    const loose = others.stdout.split("\0").filter(Boolean).map((path) => path.replace(/\/$/, ""));
    const overlap = added.stdout.split("\0").filter(Boolean).find((path) =>
      loose.some((other) => path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`)));
    if (overlap) return skipped(`untracked or ignored files would be overwritten at ${overlap}`);
  }
  if (!await onTarget(merged.sha)) return skipped("the checked-out branch or its tip changed during the merge");
  const pending = await inProgress();
  if (pending) return skipped(pending);
  const graphDiff = ["diff", "--quiet", before, merged.sha, ...graphPaths];
  const graphChanged = await git(graphDiff);
  if (graphChanged.code === 1) {
    const error = await applyUserDiff(before, merged.sha, "--index");
    return error ? skipped(error) : restored();
  }
  if (!graphChanged.ok) return skipped(gitError(graphDiff, hostRepo, graphChanged));
  // HEAD already names the new commit; read-tree gives --keep semantics against the old tree.
  const update = ["read-tree", "-m", "-u", before, merged.sha];
  const updated = await git(update);
  return updated.ok ? restored() : skipped(gitError(update, hostRepo, updated));
}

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
  const update = ["update-ref", ref, tip, before];
  const updated = await runner(update, hostRepo);
  return updated.ok ? { ok: true, sha: tip } : fail(gitError(update, hostRepo, updated));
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
  const targetSha = await revParse(targetRef, hostRepo, runner);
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
