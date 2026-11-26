// Git helpers for graph runs (the Architect keeps its own in architect.ts).
import { execFile } from "node:child_process";
import { projectId } from "./engine/paths.ts";

export interface GitResult { ok: boolean; out: string }

export function git(cwd: string, args: string[], timeout = 60_000): Promise<GitResult> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout }, (err, stdout, stderr) => {
      // Keep leading whitespace: `git status --porcelain` marks modified files with a leading space,
      // and callers slice the status code off the front of each line.
      resolve({ ok: !err, out: `${stdout ?? ""}${stderr ?? ""}`.replace(/\n+$/, "") || String(err?.message ?? "") });
    });
  });
}

// One queue per repository (project), not per graph: worktree/branch/ref writes share the same .git.
// Node work inside its own worktree is deliberately NOT wrapped — those calls stay parallel.
const repoQueues = new Map<string, Promise<void>>();
const repoStats = new Map<string, { active: number; max: number }>();
const statsOn = () => process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

export function withRepoGit<T>(projectDir: string, fn: () => Promise<T>): Promise<T> {
  const key = projectId(projectDir);
  const previous = repoQueues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  repoQueues.set(key, gate);
  const stat = statsOn() ? (repoStats.get(key) ?? { active: 0, max: 0 }) : null;
  return previous.then(async () => {
    if (stat) {
      stat.active++;
      stat.max = Math.max(stat.max, stat.active);
      repoStats.set(key, stat);
    }
    try {
      return await fn();
    } finally {
      if (stat) { stat.active--; repoStats.set(key, stat); }
      release();
      if (repoQueues.get(key) === gate) repoQueues.delete(key);
    }
  });
}

/** Test-only instrumentation: max must be 1 within one repository, independent per project. */
export function repoGitStats(projectDir: string): { active: number; max: number } {
  return { ...(repoStats.get(projectId(projectDir)) ?? { active: 0, max: 0 }) };
}
export function resetRepoGitStats(projectDir?: string): void {
  if (projectDir) repoStats.set(projectId(projectDir), { active: 0, max: 0 });
  else repoStats.clear();
}

export type BranchOutcome =
  | { ok: false; status: 409; error: string }
  | { ok: true; branch: string; created: boolean };

/**
 * The graph branch `graph/<name>` is created from the project's HEAD commit when missing. The project working
 * copy is never checked out or written: each node edits its own worktree under the app data dir.
 */
export async function prepareRunBranch(projectDir: string, name: string): Promise<BranchOutcome> {
  const inside = await git(projectDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.out.trim() !== "true") return { ok: false, status: 409, error: "the project is not a git repository — a run needs git" };
  const branch = `graph/${name}`;
  const exists = await git(projectDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  if (exists.ok) return { ok: true, branch, created: false };
  const head = await git(projectDir, ["rev-parse", "HEAD"]);
  if (!head.ok) return { ok: false, status: 409, error: `the project has no HEAD commit: ${head.out.split("\n")[0]}` };
  const created = await withRepoGit(projectDir, () => git(projectDir, ["branch", branch, head.out.trim()]));
  if (!created.ok) return { ok: false, status: 409, error: `could not create ${branch}: ${created.out.split("\n")[0]}` };
  return { ok: true, branch, created: true };
}
