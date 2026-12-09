// GitHub PR backend for Graphview (docs/container-isolation.md §5). All gh/git calls
// go through injectable runners so tests can assert the exact argument vectors.
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { GitRunner } from "./gitflow.ts";
import { systemGitRunner } from "./gitflow.ts";

const execFileAsync = promisify(execFile);

export interface GhResult { ok: boolean; code: number; stdout: string; stderr: string }
export type GhRunner = (args: string[], opts: {
  cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeoutMs?: number;
}) => Promise<GhResult>;

/** Default runner: real `gh`, with stderr carried in failed results. */
export const systemGhRunner: GhRunner = async (args, opts = {}) => {
  // Every gh call hits the GitHub API; bound it at 300s so a stalled request cannot hang the caller.
  const timeoutMs = opts.timeoutMs ?? 300_000;
  try {
    const { stdout, stderr } = await execFileAsync("gh", args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      signal: opts.signal,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
    return { ok: true, code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (err: any) {
    return {
      ok: false,
      code: typeof err?.code === "number" ? err.code : 1,
      stdout: String(err?.stdout ?? ""),
      // With no caller signal, a killed child means the timeout fired (not an abort).
      stderr: String(err?.stderr ?? "") || (err?.killed && !opts.signal ? `timed out after ${timeoutMs}ms` : ""),
    };
  }
};

type ErrorResult = { ok: false; error: string };
type PrBackend = "auto" | "github" | "local";

function ghError(args: string[], result: GhResult): string {
  const detail = result.stderr.trim() || result.stdout.trim();
  return `gh ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`;
}

/** Parse an owner/repo out of a GitHub remote URL. */
export function parseGitHubOrigin(url: string): { owner: string; repo: string } | null {
  const trimmed = url.trim();
  const match = /^(?:git@github\.com:|https?:\/\/(?:[^/@]+@)?github\.com\/)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(trimmed);
  if (!match) return null;
  return { owner: match[1]!, repo: match[2]! };
}

/**
 * Decide the PR backend once per run. "local" never uses gh; "github" requires
 * both a GitHub origin and a working `gh auth status`; "auto" uses GitHub only
 * when both hold. No mid-run fallback is performed by this module.
 */
export async function detectGitHub(args: {
  hostRepo: string; prBackend: PrBackend; runner?: GhRunner; gitRunner?: GitRunner;
}): Promise<{ ok: boolean; use: boolean; owner?: string; repo?: string; reason?: string }> {
  const { hostRepo, prBackend, runner = systemGhRunner, gitRunner = systemGitRunner } = args;
  if (prBackend === "local") return { ok: true, use: false, reason: "prBackend is local" };

  const remote = await gitRunner(["remote", "get-url", "origin"], hostRepo);
  const origin = remote.ok ? parseGitHubOrigin(remote.stdout) : null;
  if (!origin) {
    const reason = "origin is not a GitHub repository";
    return prBackend === "github"
      ? { ok: false, use: false, reason }
      : { ok: true, use: false, reason };
  }
  const auth = await runner(["auth", "status"], { cwd: hostRepo });
  if (!auth.ok) {
    const reason = `gh auth status failed: ${auth.stderr.trim() || auth.stdout.trim()}`;
    return prBackend === "github"
      ? { ok: false, use: false, reason }
      : { ok: true, use: false, reason };
  }
  return { ok: true, use: true, owner: origin.owner, repo: origin.repo };
}

/** Push a graph branch to the origin GitHub remote. */
export async function pushBranch(args: {
  hostRepo: string; branch: string; sha?: string; runner?: GitRunner;
}): Promise<{ ok: true } | ErrorResult> {
  const { hostRepo, branch, sha, runner = systemGitRunner } = args;
  const ref = `refs/heads/${branch}`;
  // A literal commit has no upstream; Graphview fetches and pushes node refs explicitly.
  const argv = ["push", ...(sha ? [] : ["-u"]), "origin", `${sha ?? ref}:${ref}`];
  const result = await runner(argv, hostRepo, undefined, { timeoutMs: 300_000 });
  const detail = result.stderr.trim() || result.stdout.trim();
  return result.ok ? { ok: true } : { ok: false, error: `git ${argv.join(" ")} failed${detail ? `: ${detail}` : ""}` };
}

/** Open a GitHub pull request and return its number and URL. */
export async function createPr(args: {
  hostRepo: string; base: string; head: string; title: string; body: string; runner?: GhRunner;
}): Promise<{ ok: true; number: number; url: string } | ErrorResult> {
  const { hostRepo, base, head, title, body, runner = systemGhRunner } = args;
  const argv = [
    "pr", "create", "--base", base, "--head", head,
    "--title", title, "--body", body,
  ];
  const result = await runner(argv, { cwd: hostRepo });
  if (!result.ok) return { ok: false, error: ghError(argv, result) };
  const match = /^\s*(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*))\s*$/m.exec(result.stdout);
  const number = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(number)) return { ok: false, error: "cannot parse a pull request URL from gh pr create output" };
  return { ok: true, number, url: match[1]! };
}

/** Merge a PR with a merge commit and return the resulting commit sha. */
export async function mergePr(args: {
  hostRepo: string; number: number; expectedHead?: string; signal?: AbortSignal; runner?: GhRunner;
}): Promise<{ ok: true; sha: string } | ErrorResult> {
  const { hostRepo, number, expectedHead, signal, runner = systemGhRunner } = args;
  const mergeArgs = ["pr", "merge", String(number), "--merge", ...(expectedHead ? ["--match-head-commit", expectedHead] : [])];
  const merged = await runner(mergeArgs, { cwd: hostRepo, signal });
  if (!merged.ok) return { ok: false, error: ghError(mergeArgs, merged) };
  const viewArgs = ["pr", "view", String(number), "--json", "mergeCommit"];
  const view = await runner(viewArgs, { cwd: hostRepo, signal });
  if (!view.ok) return { ok: false, error: ghError(viewArgs, view) };
  try {
    const parsed = JSON.parse(view.stdout) as { mergeCommit?: { oid?: unknown } | null } | null;
    const sha = parsed?.mergeCommit?.oid;
    if (typeof sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha)) return { ok: true, sha };
  } catch {
    return { ok: false, error: `cannot parse gh pr view output for PR #${number}` };
  }
  return { ok: false, error: `GitHub did not report a merge commit for PR #${number}; the merge may still be pending` };
}

export type GraphPullRequest = {
  number: number; url: string; state: "OPEN" | "MERGED" | "CLOSED";
  headRefOid: string; mergeCommit?: { oid: string } | null;
};

/** Find an open graph PR, or a PR that already delivered this exact graph tip. */
export async function findGraphPr(args: {
  hostRepo: string; base: string; head: string; sha: string; runner: GhRunner;
}): Promise<{ ok: true; pr?: GraphPullRequest } | ErrorResult> {
  const argv = ["pr", "list", "--state", "all", "--base", args.base, "--head", args.head,
    "--json", "number,url,state,headRefOid,mergeCommit,isCrossRepository"];
  const result = await args.runner(argv, { cwd: args.hostRepo });
  if (!result.ok) return { ok: false, error: ghError(argv, result) };
  try {
    const prs = (JSON.parse(result.stdout) as (GraphPullRequest & { isCrossRepository: boolean })[]).filter((pr) => !pr.isCrossRepository);
    return { ok: true, pr: prs.find((p) => p.state === "MERGED" && p.headRefOid === args.sha) ?? prs.find((p) => p.state === "OPEN") };
  } catch { return { ok: false, error: "Cannot read GitHub graph pull requests." }; }
}

/** GitHub reports UNKNOWN while it computes mergeability after a push. */
export async function waitForMergeability(args: {
  hostRepo: string; number: number; sha: string; runner: GhRunner; signal?: AbortSignal; pollMs?: number;
}): Promise<{ ok: true; merged?: string } | ErrorResult> {
  const argv = ["pr", "view", String(args.number), "--json", "state,headRefOid,mergeable,mergeCommit"];
  for (let attempt = 0; attempt < 30; attempt++) {
    args.signal?.throwIfAborted();
    const result = await args.runner(argv, { cwd: args.hostRepo, signal: args.signal });
    if (!result.ok) return { ok: false, error: ghError(argv, result) };
    let pr: GraphPullRequest & { mergeable: string };
    try { pr = JSON.parse(result.stdout); }
    catch { return { ok: false, error: `Cannot read mergeability of PR #${args.number}.` }; }
    if (pr.state === "CLOSED") return { ok: false, error: `Graph PR #${args.number} was closed.` };
    if (pr.headRefOid === args.sha) {
      if (pr.state === "MERGED" && pr.mergeCommit?.oid) return { ok: true, merged: pr.mergeCommit.oid };
      if (pr.state === "OPEN" && pr.mergeable === "MERGEABLE") return { ok: true };
      if (pr.mergeable === "CONFLICTING") return { ok: false, error: `Graph PR #${args.number} is not mergeable. Reconcile it with the base branch before retrying.` };
    }
    await delay(args.pollMs ?? 1000, undefined, { signal: args.signal });
  }
  return { ok: false, error: `GitHub did not report a definite mergeable state for PR #${args.number} at ${args.sha}.` };
}
