// Engine-owned git helpers for detached fork worktrees. No other engine module is needed here.
// Every git call uses execFile with an args array and an explicit cwd; these calls are made by
// the engine itself (never by agents), so they do not go through the node command gate in run.ts.
import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { lstat, mkdtemp, mkdir, readdir, readlink, realpath, rm, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve as resolvePath, sep } from "node:path";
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

/** Local ops only in this module; bound each git call so a stall cannot hang the caller. */
const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Neutralise config-defined executors for every call. Worktree .git/config is the host
 * repo's own (not agent-writable), so no local-config scrub is done here; residual risk:
 * committed .gitattributes can name a filter driver defined in host config, which still
 * runs on checkout/add — documented, structural fix later.
 */
const SANITISED_ARGS = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "core.pager=cat"];

async function git(dir: string, args: string[], env: NodeJS.ProcessEnv = {}, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<GitResult> {
  try {
    return await execFileAsync("git", [...SANITISED_ARGS, ...args], {
      cwd: dir,
      env: { ...process.env, ...env },
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (err: any) {
    const e = err as { stderr?: string | Buffer; stdout?: string | Buffer };
    const stderr = String(e.stderr ?? "").trim() || (err?.killed ? `timed out after ${timeoutMs}ms` : "");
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

/**
 * Dependency symlinks created by linkDeps. They are engine-owned, not project files:
 * a `.gitignore` entry with a trailing slash only matches directories, so `git add -A`
 * would otherwise record the symlink as a change and a join would write it into the parent.
 * The set survives in-memory across a run; `outsideLinks` also discovers links after a restart.
 */
const linkedDeps = new Map<string, Set<string>>();

function rememberLink(dir: string, rel: string): void {
  const key = resolvePath(dir);
  const set = linkedDeps.get(key) ?? new Set<string>();
  set.add(rel);
  linkedDeps.set(key, set);
}

async function outsideLinks(dir: string): Promise<Set<string>> {
  const found = new Set(linkedDeps.get(resolvePath(dir)) ?? []);
  const base = resolvePath(dir);
  const visit = async (folder: string, depth: number): Promise<void> => {
    if (depth > 4) return;
    let entries: Dirent[];
    try { entries = await readdir(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(folder, entry.name);
      const rel = relative(base, full);
      if (entry.isSymbolicLink()) {
        try {
          const target = await realpath(full);
          if (target !== base && !target.startsWith(base + sep)) found.add(rel);
        } catch { /* dangling links are not engine dependency links */ }
      } else if (entry.isDirectory() && entry.name !== ".git") {
        await visit(full, depth + 1);
      }
    }
  };
  await visit(base, 0);
  return found;
}

/** Exclude engine-linked dependency paths from a path list (changed files, conflicts, diffs). */
function filterLinked(dir: string, paths: string[], links: Set<string>): string[] {
  return paths.filter((p) => !links.has(p) && ![...links].some((l) => p === l || p.startsWith(l + "/")));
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
export async function gitInfo(dir: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<GitInfo> {
  let version: string;
  try {
    version = (await git(dir, ["--version"], {}, timeoutMs)).stdout.trim();
  } catch (err) {
    return { ok: false, error: `cannot run git: ${(err as Error).message}` };
  }
  const parsed = parseVersion(version);
  if (!atLeast(parsed, 2, 40)) {
    return { ok: false, error: `git 2.40 or newer is required for forks (found ${parsed ? parsed.join(".") : version})` };
  }
  try {
    const out = (await git(dir, ["rev-parse", "--show-toplevel"], {}, timeoutMs)).stdout.trim();
    if (!out) return { ok: false, error: "forks need a git repository" };
    return { ok: true, topLevel: resolvePath(out), version };
  } catch {
    return { ok: false, error: "forks need a git repository" };
  }
}

/** Get the HEAD commit sha, or null when HEAD is unborn. */
async function headCommit(dir: string, env: NodeJS.ProcessEnv = {}, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<string | null> {
  try {
    const out = (await git(dir, ["rev-parse", "--verify", "HEAD"], env, timeoutMs)).stdout.trim();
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
export async function snapshot(dir: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<string> {
  const tmp = await mkdtemp(join(tmpdir(), "graphview-index-"));
  const index = join(tmp, "index");
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: index };
  try {
    const parent = await headCommit(dir, {}, timeoutMs);
    const args = parent ? ["read-tree", parent] : ["read-tree", "--empty"];
    await git(dir, args, env, timeoutMs);
    const links = await outsideLinks(dir);
    const pathspecs = [".", ...[...links].map((p) => `:(exclude)${p}`)];
    await git(dir, ["add", "-A", "--", ...pathspecs], env, timeoutMs);
    const tree = (await git(dir, ["write-tree"], env, timeoutMs)).stdout.trim();
    const commitArgs = ["commit-tree", tree, "-m", "graphview snapshot"];
    if (parent) commitArgs.push("-p", parent);
    const sha = (await git(dir, commitArgs, env, timeoutMs)).stdout.trim();
    if (!/^[0-9a-f]{40,}$/.test(sha)) throw new Error(`git commit-tree returned an unexpected sha: ${sha}`);
    return sha;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Add a detached worktree at `commit`, creating parent dirs; leave existing worktrees alone. */
export async function addWorktree(repoDir: string, path: string, commit: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  try {
    await git(repoDir, ["worktree", "add", "--detach", path, commit], {}, timeoutMs);
  } catch (err) {
    // Idempotent: an already-registered worktree at any commit is fine.
    const listed = await git(repoDir, ["worktree", "list", "--porcelain"], {}, timeoutMs).catch(() => ({ stdout: "" }));
    const blocks = listed.stdout.split(/\n\s*\n/);
    if (blocks.some((b) => b.split("\n").includes(`worktree ${resolvePath(path)}`))) return;
    throw err;
  }
}

/** Recursively find node_modules directories up to depth 3, skipping .git and not descending into node_modules. */
export async function findNodeModules(dir: string, depth: number, base: string, found: string[]): Promise<void> {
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
    // Container mounts are canonicalised, so the link target must be too or a symlinked
    // project path resolves to a MODULE_NOT_FOUND inside the check container.
    const canonical = await realpath(source).catch(() => source);
    try {
      await symlink(canonical, target, "dir");
      linked.push(rel);
      rememberLink(toDir, rel);
    } catch (err: any) {
      if (err?.code !== "EEXIST") throw err;
    }
  }
  return linked;
}

/** Remove the dependency symlinks linkDeps seeded into dir, so `git add -A` never records them.
 *  Discovers them by target (node_modules pointing outside dir), not by this process's history.
 *  A tracked symlink is a project file: deleting it would publish its removal. */
export async function unlinkDeps(dir: string): Promise<void> {
  const base = resolvePath(dir);
  const seeded = linkedDeps.get(base) ?? new Set<string>();
  const candidates = [...(await outsideLinks(dir))].filter((rel) => rel.split(sep).includes("node_modules"));
  if (candidates.length === 0) {
    linkedDeps.delete(base);
    return;
  }
  let tracked: Set<string> | undefined;
  try {
    const out = (await git(dir, ["ls-files", "-z", "--", ...candidates])).stdout;
    tracked = new Set(out.split("\0").filter(Boolean));
  } catch {
    // Cannot prove what git tracks: fall back to only what this process seeded.
  }
  for (const rel of candidates) {
    if (tracked) {
      if ([...tracked].some((p) => p === rel || p.startsWith(rel + sep))) continue;
    } else if (!seeded.has(rel)) continue;
    await unlink(join(base, rel)).catch(() => {});
  }
  linkedDeps.delete(base);
}

/** Remove a worktree and prune stale worktree metadata; idempotent when already gone. */
export async function removeWorktree(repoDir: string, path: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<void> {
  try {
    await git(repoDir, ["worktree", "remove", "--force", path], {}, timeoutMs);
  } catch (err) {
    const msg = (err as Error).message;
    if (!/not a working tree|does not exist|is not a worktree|failed to remove/i.test(msg)) throw err;
  }
  await git(repoDir, ["worktree", "prune"], {}, timeoutMs);
}

/** Paths that differ between two commits (added, deleted or modified). */
export async function changedFiles(repoDir: string, base: string, commit: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<string[]> {
  const out = (await git(repoDir, ["diff", "--name-only", "-z", base, commit], {}, timeoutMs)).stdout;
  return filterLinked(repoDir, out.split("\0").filter(Boolean), await outsideLinks(repoDir));
}

/** Human-readable diffstat of the changes between two commits. */
export async function diffStat(repoDir: string, base: string, commit: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<string> {
  const raw = (await git(repoDir, ["diff", "--stat", base, commit], {}, timeoutMs)).stdout.trimEnd();
  const links = await outsideLinks(repoDir);
  return raw.split("\n").filter((line) => ![...links].some((l) => line.trim().startsWith(l) || line.trim().endsWith(l))).join("\n");
}

/** Remove file ancestors blocking a path (file→directory replacement), then create its parent directory. */
async function ensureParentDir(targetDir: string, path: string): Promise<void> {
  const parts = path.split("/");
  for (let i = 1; i < parts.length; i++) {
    const ancestor = join(targetDir, ...parts.slice(0, i));
    let stat;
    try { stat = await lstat(ancestor); } catch { continue; }
    if (!stat.isDirectory()) await rm(ancestor, { recursive: true, force: true });
  }
  await mkdir(join(targetDir, ...parts.slice(0, -1)), { recursive: true });
}

/**
 * Remove `path` only when every ancestor is a real directory inside targetDir.
 * A symlinked ancestor (e.g. written earlier in this merge) would otherwise
 * resolve the removal onto files outside the repo, so skip it: the entry it
 * replaced is already gone from inside the repo.
 */
async function rmInside(targetDir: string, path: string): Promise<void> {
  const parts = path.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return;
  for (let i = 1; i < parts.length; i++) {
    let stat;
    try { stat = await lstat(join(targetDir, ...parts.slice(0, i))); } catch { return; }
    if (!stat.isDirectory()) return;
  }
  await rm(join(targetDir, ...parts), { recursive: true, force: true });
}

/** Read a blob from a tree as bytes (needed for binary-safe file writes). */
async function readBlob(dir: string, treeish: string, path: string, env: NodeJS.ProcessEnv, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<Buffer> {
  const result = await execFileAsync("git", [...SANITISED_ARGS, "cat-file", "blob", `${treeish}:${path}`], {
    cwd: dir,
    env: { ...process.env, ...env },
    timeout: timeoutMs,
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
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<{ changed: string[]; conflicts: string[] }> {
  const target = await snapshot(targetDir, timeoutMs);
  const result = await git(targetDir, [
    "merge-tree", "--write-tree", "--name-only", `--merge-base=${base}`, target, branchCommit,
  ], {}, timeoutMs).then(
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
  const links = await outsideLinks(targetDir);
  const conflicts: string[] = [];
  for (const line of lines.slice(1)) {
    if (line === "") break;
    if (line.trim() && filterLinked(targetDir, [line.trim()], links).length > 0) conflicts.push(line.trim());
  }

  const tmp = await mkdtemp(join(tmpdir(), "graphview-merge-"));
  const index = join(tmp, "index");
  const env = { ...SNAPSHOT_IDENTITY, GIT_INDEX_FILE: index };
  const changed: string[] = [];
  try {
    await git(targetDir, ["read-tree", tree], env, timeoutMs);
    const stagedRows = (await git(targetDir, ["ls-files", "--cached", "-s", "-z"], env, timeoutMs)).stdout.split("\0").filter(Boolean);
    const modes = new Map<string, string>();
    for (const row of stagedRows) {
      const m = /^(\d+) [0-9a-f]+ \d+\t(.*)$/s.exec(row);
      // row format: <mode> <object> <stage>\t<path>
      if (m) modes.set(m[2]!, m[1]!);
    }
    const entries = [...modes.keys()];
    const wanted = new Set([...entries, ...conflicts]);
    // Only paths that differ from the target snapshot need touching, so a target's
    // own uncommitted edits in untouched files are preserved.
    const changedEntries = filterLinked(targetDir, (await git(targetDir, ["diff", "--cached", "--name-only", "-z", target], env, timeoutMs)).stdout
      .split("\0").filter(Boolean), links);
    const { writeFile, chmod } = await import("node:fs/promises");
    for (const path of [...wanted].sort()) {
      if (filterLinked(targetDir, [path], links).length === 0) continue;
      if (!conflicts.includes(path) && !changedEntries.includes(path)) continue;
      const dest = join(targetDir, path);
      const mode = modes.get(path);
      if (mode) {
        let data: Buffer;
        try {
          data = await readBlob(targetDir, tree, path, env, timeoutMs);
        } catch {
          continue;
        }
        // A file may be replacing a directory (or vice versa): clear the old entry first.
        await rmInside(targetDir, path).catch(() => {});
        await ensureParentDir(targetDir, path);
        if (mode === "120000") {
          await symlink(data.toString("utf8"), dest);
        } else {
          await writeFile(dest, data);
          if (mode === "100755") await chmod(dest, 0o755);
        }
      } else {
        // A path listed as conflicted but absent from the merge tree was deleted.
        await rmInside(targetDir, path);
      }
      changed.push(path);
    }
    // Delete files that exist in the target snapshot but not in the merged tree.
    const previous = (await git(targetDir, ["ls-tree", "-r", "--name-only", "-z", target], {}, timeoutMs)).stdout.split("\0").filter(Boolean);
    for (const path of previous) {
      if (entries.includes(path)) continue; // still present in the merged tree
      if (entries.some((p) => p.startsWith(path + "/"))) continue; // replaced by a directory
      if (!changedEntries.includes(path)) continue; // not part of the branch's changes
      await rmInside(targetDir, path);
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
export async function commitFiles(repoDir: string, files: string[], message: string, timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<string> {
  if (!files.length) throw new Error("commitFiles needs at least one file");
  const who = await git(repoDir, ["var", "GIT_AUTHOR_IDENT"], {}, timeoutMs).catch(() => null);
  if (!who?.stdout.trim()) {
    throw new Error("git identity is not configured (set user.name and user.email)");
  }
  await git(repoDir, ["add", "-A", "--", ...files], {}, timeoutMs);
  const staged = (await git(repoDir, ["diff", "--cached", "--name-only", "-z", "--", ...files], {}, timeoutMs)).stdout
    .split("\0").some(Boolean);
  if (!staged) throw new Error(`nothing changed in ${files.join(", ")}`);
  await git(repoDir, ["commit", "-m", message, "--", ...files], {}, timeoutMs);
  const sha = (await git(repoDir, ["rev-parse", "HEAD"], {}, timeoutMs)).stdout.trim();
  return sha;
}
