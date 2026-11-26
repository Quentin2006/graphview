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
 * Phase 3 working copy: the project directory itself, on the graph's branch `graph/<name>`.
 * Refuses a dirty tree (a run must never sweep uncommitted work into its commits); creates the branch from HEAD
 * when missing. Per-graph worktrees come in phase 5.
 */
export async function prepareRunBranch(projectDir: string, name: string): Promise<BranchOutcome> {
  const inside = await git(projectDir, ["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.out.trim() !== "true") return { ok: false, status: 409, error: "the project is not a git repository — a run needs git" };
  const dirty = await git(projectDir, ["status", "--porcelain"]);
  if (!dirty.ok) return { ok: false, status: 409, error: `git status failed: ${dirty.out.split("\n")[0]}` };
  if (dirty.out !== "") {
    const offenders = dirty.out.split("\n").slice(0, 5).map((l) => l.slice(3)).join(", ");
    return { ok: false, status: 409, error: `the working tree is dirty (${offenders}${dirty.out.split("\n").length > 5 ? ", …" : ""}) — commit or stash first` };
  }
  const branch = `graph/${name}`;
  const current = await git(projectDir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current.ok && current.out.trim() === branch) return { ok: true, branch, created: false };
  const exists = await git(projectDir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
  const created = !exists.ok;
  const checkout = created
    ? await git(projectDir, ["checkout", "-b", branch])
    : await git(projectDir, ["checkout", branch]);
  if (!checkout.ok) return { ok: false, status: 409, error: `could not ${created ? "create" : "check out"} ${branch}: ${checkout.out.split("\n")[0]}` };
  return { ok: true, branch, created };
}
