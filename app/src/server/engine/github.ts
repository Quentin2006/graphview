// GitHub PR backend for Graphview (docs/container-isolation.md §5). All gh/git calls
// go through injectable runners so tests can assert the exact argument vectors.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitRunner } from "./gitflow.ts";
import { systemGitRunner } from "./gitflow.ts";

const execFileAsync = promisify(execFile);

export interface GhResult { ok: boolean; code: number; stdout: string; stderr: string }
export type GhRunner = (args: string[], opts: {
  cwd?: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal;
}) => Promise<GhResult>;

/** Default runner: real `gh`, with stderr carried in failed results. */
export const systemGhRunner: GhRunner = async (args, opts = {}) => {
  try {
    const { stdout, stderr } = await execFileAsync("gh", args, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      signal: opts.signal,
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
  hostRepo: string; branch: string; runner?: GhRunner;
}): Promise<{ ok: true } | ErrorResult> {
  const { hostRepo, branch, runner = systemGhRunner } = args;
  const argv = ["push", "-u", "origin", `refs/heads/${branch}:refs/heads/${branch}`];
  const result = await runner(argv, { cwd: hostRepo });
  return result.ok ? { ok: true } : { ok: false, error: ghError(argv, result) };
}

/** Open a GitHub pull request and return its number and URL. */
export async function createPr(args: {
  hostRepo: string; base: string; head: string; title: string; body: string; runner?: GhRunner;
}): Promise<{ ok: true; number: number; url: string } | ErrorResult> {
  const { hostRepo, base, head, title, body, runner = systemGhRunner } = args;
  const argv = [
    "pr", "create", "--base", base, "--head", head,
    "--title", title, "--body", body, "--json", "number,url",
  ];
  const result = await runner(argv, { cwd: hostRepo });
  if (!result.ok) return { ok: false, error: ghError(argv, result) };
  try {
    const parsed = JSON.parse(result.stdout) as { number?: number; url?: string };
    if (typeof parsed.number !== "number" || typeof parsed.url !== "string") {
      return { ok: false, error: "gh pr create did not return a number and url" };
    }
    return { ok: true, number: parsed.number, url: parsed.url };
  } catch (err) {
    return { ok: false, error: `cannot parse gh pr create output: ${(err as Error).message}` };
  }
}

/** Post a review verdict (approve or request changes) on a PR. */
export async function postReview(args: {
  hostRepo: string; number: number; verdict: "approve" | "changes"; comments: string; runner?: GhRunner;
}): Promise<{ ok: true } | ErrorResult> {
  const { hostRepo, number, verdict, comments, runner = systemGhRunner } = args;
  const flag = verdict === "approve" ? "--approve" : "--request-changes";
  const argv = ["pr", "review", String(number), flag, "--body", comments];
  const result = await runner(argv, { cwd: hostRepo });
  return result.ok ? { ok: true } : { ok: false, error: ghError(argv, result) };
}

/** Merge a PR with a merge commit and return the resulting commit sha. */
export async function mergePr(args: {
  hostRepo: string; number: number; runner?: GhRunner;
}): Promise<{ ok: true; sha: string } | ErrorResult> {
  const { hostRepo, number, runner = systemGhRunner } = args;
  const mergeArgs = ["pr", "merge", String(number), "--merge"];
  const merged = await runner(mergeArgs, { cwd: hostRepo });
  if (!merged.ok) return { ok: false, error: ghError(mergeArgs, merged) };
  const viewArgs = ["pr", "view", String(number), "--json", "state,mergedAt"];
  const view = await runner(viewArgs, { cwd: hostRepo });
  if (!view.ok) return { ok: false, error: ghError(viewArgs, view) };
  let sha = "";
  try {
    const parsed = JSON.parse(view.stdout) as { mergedAt?: string | null };
    sha = parsed.mergedAt ?? "";
  } catch {
    // Some gh versions omit the field; the engine can fetch the branch instead.
  }
  return { ok: true, sha };
}
