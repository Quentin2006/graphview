// Engine-owned git helpers for detached fork worktrees. No other engine module is needed here.
// Every git call uses execFile with an args array and an explicit cwd; these calls are made by
// the engine itself (never by agents), so they do not go through the node command gate in run.ts.
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { mkdtemp, mkdir, readdir, readlink, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Identity used only for the internal snapshot commit object (never for user commits). */
const SNAPSHOT_IDENTITY = {
  GIT_AUTHOR_NAME: "Graphview",
  GIT_AUTHOR_EMAIL: "graphview@localhost.invalid",
  GIT_COMMITTER_NAME: "Graphview",
  GIT_COMMITTER_EMAIL: "graphview@localhost.invalid",
};

/** Result of a `git` call, with stderr included in errors. */
type GitResult = { stdout: string; stderr: string };

async function git(dir: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<GitResult> {
  try {
    return await execFileAsync("git", args, {
      cwd: dir,
      env: { ...process.env, ...env },
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err: any) {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer };
    const stderr = String(e.stderr ?? "").trim();
    const detail = stderr ? `: ${stderr}` : "";
    const wrapped = new Error(`git ${args.join(" ")} failed in ${dir}${detail}`) as Error & { stdout?: string; stderr?: string; code?: number };
    wrapped.stdout = String(e.stdout ?? "");
    wrapped.stderr = stderr;
    wrapped.code = err?.code;
    throw wrapped;
  }
}

function parseVersion(raw: string): [number, number] | null {
  const m = /^git version (\d+)\.(\d+)/.exec(raw.trim());
  return m ? [Number(m[1]), Number(m[2])] : null;
}

/** Compare a parsed git version against (major, minor). */
function atLeast(v: [number, number] | null, major: number, minor: number): boolean {
  return !!v && (v[0] > major || (v[0] === major && v[1] >= minor));
}

export type GitInfo = { ok: true; topLevel: string; version: string } | { ok: false; error: string };

/**
 * Check that dir is inside a git work tree and that git supports
 * `git merge-tree --write-tree --merge-base=<base> T B`.
 *
 * Verified on this machine with git 2.56.1: `--merge-base=<tree-ish>` and the
 * `--write-tree` conflict report are present. `--merge-base` was introduced in
 * git 2.38 and is documented in 2.39; we require **git 2.40 or newer** to leave
 * margin for the conflicted-path output form (`--name-only` / `-z`).
 */
export async function gitInfo(dir: string): Promise<GitInfo> {
  let version: string;
  try {
    version = (await git(dir, ["--version"])).stdout.trim();
  } catch (err) {
    return { ok: false, error: `cannot run git: ${(err as Error).message}` };
  }
  const parsed = parseVersion(version);
  if (!atLeast(parsed, 2, 40)) {
    return { ok: false, error: `git 2.40 or newer is required for forks (found ${parsed ? parsed.join(".") : version})` };
  }
  try {
    const out = (await git(dir, ["rev-parse", "--show-toplevel"])).stdout.trim();
    if (!out) return { ok: false, error: "forks need a git repository" };
    return { ok: true, topLevel: resolvePath(out), version };
  } catch {
    return { ok: false, error: "forks need a git repository" };
  }
}

/** Get the HEAD commit sha, or null when HEAD is unborn. */
async function headCommit(dir: string, env: NodeJS.ProcessEnv = {}): Promise<string | null> {
  try {
    const out = (await git(dir, ["rev-parse", "--verify", "HEAD"], env)).stdout.trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * Commit a snapshot of the *entire* working tree (tracked edits, untracked
 * non-ignored files and deletions) using a temporary index. Real index, HEAD,
 * refs and working tree are never touched; works in linked worktrees too.
 */
export async function snapshot(dir: string): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "graphview-index-"));
  const index = join(tmp, "index");
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: index };
  try {
    const parent = await headCommit(dir);
    const args = parent ? ["read-tree", parent] : ["read-tree", "--empty"];
    await git(dir, args, env);
    await git(dir, ["add", "-A", "--", "."], env);
    const tree = (await git(dir, ["write-tree"], env)).stdout.trim();
    const commitArgs = ["commit-tree", tree, "-m", "graphview snapshot"];
    if (parent) commitArgs.push("-p", parent);
    const sha = (await git(dir, commitArgs, env)).stdout.trim();
    if (!/^[0-9a-f]{40,}$/.test(sha)) throw new Error(`git commit-tree returned an unexpected sha: ${sha}`);
    return sha;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Add a detached worktree at `commit`, creating parent dirs; leave existing worktrees alone. */
export async function addWorktree(repoDir: string, path: string, commit: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await git(repoDir, ["worktree", "add", "--detach", path, commit]);
  } catch (err) {
    // Idempotent: an already-registered worktree at any commit is fine.
    const listed = await git(repoDir, ["worktree", "list", "--porcelain"]).catch(() => ({ stdout: "" }));
    const blocks = listed.stdout.split(/\n\s*\n/);
    if (blocks.some((b) => b.split("\n").includes(`worktree ${resolvePath(path)}`))) return;
    throw err;
  }
}

/** Recursively find node_modules directories up to depth 3, skipping .git and not descending into node_modules. */
async function findNodeModules(dir: string, depth: number, base: string, found: string[]): Promise<void> {
  if (depth > 3) return;
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === ".git") continue;
    if (entry.name === "node_modules") {
      found.push(relative(base, join(dir, entry.name)));
      continue; // do not descend into node_modules
    }
    await findNodeModules(join(dir, entry.name), depth + 1, base, found);
  }
}

/** Symlink dependencies found in fromDir into toDir when missing; return the linked relative paths. */
export async function linkDeps(fromDir: string, toDir: string): Promise<string[]> {
  const found: string[] = [];
  await findNodeModules(fromDir, 0, fromDir, found);
  const linked: string[] = [];
  for (const rel of found.sort()) {
    const source = join(fromDir, rel);
    const target = join(toDir, rel);
    let exists = false;
    try {
      await readlink(target);
      exists = true;
    } catch {
      try {
        const { stat } = await import("node:fs/promises");
        await stat(target);
        exists = true;
      } catch {
        exists = false;
      }
    }
    if (exists) continue;
    await mkdir(dirname(target), { recursive: true });
    try {
      await symlink(source, target, "dir");
      linked.push(rel);
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  return linked;
}

/** Remove a worktree and prune stale worktree metadata; idempotent when already gone. */
export async function removeWorktree(repoDir: string, path: string): Promise<void> {
  try {
    await git(repoDir, ["worktree", "remove", "--force", path]);
  } catch (err) {
    const msg = (err as Error).message;
    if (!/not a working tree|does not exist|is not a worktree|failed to remove/i.test(msg)) throw err;
  }
  await git(repoDir, ["worktree", "prune"]);
}

/** Paths that differ between two commits (added, deleted or modified). */
export async function changedFiles(repoDir: string, base: string, commit: string): Promise<string[]> {
  const out = (await git(repoDir, ["diff", "--name-only", "-z", base, commit])).stdout;
  return out.split("\0").filter(Boolean);
}

/** Human-readable diffstat of the changes between two commits. */
export async function diffStat(repoDir: string, base: string, commit: string): Promise<string> {
  return (await git(repoDir, ["diff", "--stat", base, commit])).stdout.trimEnd();
}

/** Read a blob from a tree as bytes (needed for binary-safe file writes). */
async function readBlob(dir: string, treeish: string, path: string, env: NodeJS.ProcessEnv): Promise<Buffer> {
  const result = await execFileAsync("git", ["cat-file", "blob", `${treeish}:${path}`], {
    cwd: dir,
    env: { ...process.env, ...env },
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.stdout as Buffer;
}

/**
 * Merge the branch's changes (relative to `base`) into targetDir's *current*
 * working tree, which may have its own uncommitted changes. The real index,
 * HEAD and refs are never touched: we snapshot the target, run merge-tree with
 * an explicit merge base, then write only the differing paths (with conflict
 * markers for conflicts) into the working tree.
 */
export async function mergeInto(
  targetDir: string,
  base: string,
  branchCommit: string,
): Promise<{ changed: string[]; conflicts: string[] }> {
  const target = await snapshot(targetDir);
  const result = await git(targetDir, [
    "merge-tree", "--write-tree", "--name-only", `--merge-base=${base}`, target, branchCommit,
  ]).then(
    (r) => ({ ok: true as const, ...r }),
    (err) => {
      // merge-tree exits 1 on conflicts but still prints the tree and paths.
      const e = err as Error & { stdout?: string; stderr?: string };
      if (e.stdout && /^[0-9a-f]{40,}\n/.test(e.stdout)) return { ok: false as const, stdout: e.stdout, stderr: e.stderr ?? "" };
      throw err;
    },
  );

  const lines = result.stdout.split("\n");
  const tree = lines[0]!.trim();
  // With --name-only, conflicted paths are listed one per line after the tree OID,
  // followed by a blank line and human-readable messages.
  const conflicts: string[] = [];
  for (const line of lines.slice(1)) {
    if (line === "") break;
    if (line.trim()) conflicts.push(line.trim());
  }

  const tmp = await mkdtemp(join(tmpdir(), "graphview-merge-"));
  const index = join(tmp, "index");
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: index };
  const changed: string[] = [];
  try {
    await git(targetDir, ["read-tree", tree], env);
    const entries = (await git(targetDir, ["ls-files", "--cached", "-z"], env)).stdout.split("\0").filter(Boolean);
    const wanted = new Set([...entries, ...conflicts]);
    // Only paths that differ from the target snapshot need touching, so a target's
    // own uncommitted edits in untouched files are preserved.
    const changedEntries = (await git(targetDir, ["diff", "--cached", "--name-only", "-z", target], env)).stdout
      .split("\0").filter(Boolean);
    for (const path of [...wanted].sort()) {
      if (!conflicts.includes(path) && !changedEntries.includes(path)) continue;
      if (entries.includes(path)) {
        let data: Buffer;
        try {
          data = await readBlob(targetDir, tree, path, env);
        } catch {
          continue;
        }
        const dest = join(targetDir, path);
        await mkdir(dirname(dest), { recursive: true });
        const { writeFile } = await import("node:fs/promises");
        await writeFile(dest, data);
      } else {
        // A path listed as conflicted but absent from the merge tree was deleted.
        const dest = join(targetDir, path);
        try {
          await rm(dest, { force: true });
        } catch {
          // already gone
        }
      }
      changed.push(path);
    }
    // Delete files that exist in the target snapshot but not in the merged tree.
    const previous = (await git(targetDir, ["ls-tree", "-r", "--name-only", "-z", target])).stdout.split("\0").filter(Boolean);
    for (const path of previous) {
      if (entries.includes(path)) continue; // still present in the merged tree
      if (!changedEntries.includes(path)) continue; // not part of the branch's changes
      await rm(join(targetDir, path), { force: true });
      if (!changed.includes(path)) changed.push(path);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
  return { changed, conflicts };
}

/**
 * The only function that touches the user's history: stage and pathspec-commit
 * exactly `files`. Other staged changes stay staged and uncommitted.
 */
export async function commitFiles(repoDir: string, files: string[], message: string): Promise<string> {
  if (!files.length) throw new Error("commitFiles needs at least one file");
  const who = await git(repoDir, ["var", "GIT_AUTHOR_IDENT"]).catch(() => null);
  if (!who?.stdout.trim()) {
    throw new Error("git identity is not configured (set user.name and user.email)");
  }
  await git(repoDir, ["add", "-A", "--", ...files]);
  const staged = (await git(repoDir, ["diff", "--cached", "--name-only", "-z", "--", ...files])).stdout
    .split("\0").some(Boolean);
  if (!staged) throw new Error(`nothing changed in ${files.join(", ")}`);
  await git(repoDir, ["commit", "-m", message, "--", ...files]);
  const sha = (await git(repoDir, ["rev-parse", "HEAD"])).stdout.trim();
  return sha;
}
