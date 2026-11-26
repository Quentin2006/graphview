// Git helpers for graph runs (the Architect keeps its own in architect.ts).
import { execFile } from "node:child_process";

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
  const created = await git(projectDir, ["branch", branch, head.out.trim()]);
  if (!created.ok) return { ok: false, status: 409, error: `could not create ${branch}: ${created.out.split("\n")[0]}` };
  return { ok: true, branch, created: true };
}
