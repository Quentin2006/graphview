// Shared dependency cache for host lane clones (E1 / BUG-6).
// Keyed by sha256(package-lock.json + package.json) under <dataDir>/deps/<hash>/.
// Cache hits are COPIES, not the symlinks linkDeps makes for legacy forks: lanes commit
// with plain `git add -A`, which would record an outside-pointing symlink as a change,
// and a shared symlink would let one lane's install mutate every other lane.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { acquireFileLock } from "./filelock.ts";
import { findNodeModules } from "./worktree.ts";

const execFileAsync = promisify(execFile);
const MARKER = ".complete";
const DEFAULT_MAX_ENTRIES = 3;
const LOCK_WAIT_MS = 600_000;

export type DepsResult =
  | { status: "none" | "present" | "hit" | "installed"; hash?: string }
  | { status: "error"; hash?: string; error: string };

/** Cache key for a lane tree, or null when it has no root package-lock.json. */
export async function lockfileHash(laneDir: string): Promise<string | null> {
  let lock: Buffer;
  try {
    lock = await readFile(join(laneDir, "package-lock.json"));
  } catch {
    return null;
  }
  const pkg = await readFile(join(laneDir, "package.json")).catch(() => Buffer.alloc(0));
  return createHash("sha256").update(lock).update("\0").update(pkg).digest("hex");
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/** node_modules dirs (relative paths) present in a tree. */
async function nodeModulesIn(dir: string): Promise<string[]> {
  const found: string[] = [];
  await findNodeModules(dir, 0, dir, found);
  return found.sort();
}

/** Copy every node_modules tree missing in `toDir` from `fromDir`. */
async function copyDeps(fromDir: string, toDir: string): Promise<void> {
  for (const rel of await nodeModulesIn(fromDir)) {
    const dest = join(toDir, rel);
    if (await exists(dest)) continue;
    await mkdir(dirname(dest), { recursive: true });
    await cp(join(fromDir, rel), dest, { recursive: true });
  }
}

const isComplete = (cacheDir: string): Promise<boolean> => exists(join(cacheDir, MARKER));

/** Drop oldest complete entries past the cap so the cache cannot grow without bound. */
async function prune(depsDir: string, keep: string, maxEntries: number): Promise<void> {
  const entries: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of await readdir(depsDir).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{64}$/.test(name) || name === keep) continue;
    const dir = join(depsDir, name);
    if (!(await isComplete(dir))) continue;
    entries.push({ name, mtimeMs: (await stat(dir).catch(() => null))?.mtimeMs ?? 0 });
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const e of entries.slice(0, Math.max(0, entries.length + 1 - maxEntries))) {
    await rm(join(depsDir, e.name), { recursive: true, force: true }).catch(() => {});
  }
}

const defaultInstall = async (dir: string): Promise<void> => {
  await execFileAsync("npm", ["ci"], { cwd: dir, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
};

/**
 * Preflight for a host lane with no node_modules: copy from the cache on a hit,
 * otherwise `npm ci` once (under a cross-process lock) and populate the cache by
 * staging a copy and atomically renaming it into place. Best-effort by contract:
 * failures return "error" instead of throwing so the agent can install itself.
 */
export async function ensureLaneDeps(args: {
  laneDir: string;
  dataDir: string;
  install?: (dir: string) => Promise<void>;
  maxEntries?: number;
}): Promise<DepsResult> {
  const hash = await lockfileHash(args.laneDir).catch(() => null);
  if (!hash) return { status: "none" };
  if ((await nodeModulesIn(args.laneDir)).length > 0) return { status: "present", hash };

  const depsDir = join(args.dataDir, "deps");
  const cacheDir = join(depsDir, hash);
  const maxEntries = args.maxEntries ?? DEFAULT_MAX_ENTRIES;
  if (await isComplete(cacheDir)) {
    await copyDeps(cacheDir, args.laneDir);
    return { status: "hit", hash };
  }

  await mkdir(depsDir, { recursive: true });
  const release = await acquireFileLock(join(depsDir, `${hash}.lock`), { waitMs: LOCK_WAIT_MS }).catch(
    (e: Error) => e,
  );
  if (release instanceof Error) return { status: "error", hash, error: release.message };
  try {
    // Another lane may have populated the cache while we waited for the lock.
    if (await isComplete(cacheDir)) {
      await copyDeps(cacheDir, args.laneDir);
      return { status: "hit", hash };
    }
    if ((await nodeModulesIn(args.laneDir)).length === 0) {
      await (args.install ?? defaultInstall)(args.laneDir);
    }
    if ((await nodeModulesIn(args.laneDir)).length === 0) {
      return { status: "error", hash, error: "install produced no node_modules" };
    }
    const staging = join(depsDir, `${hash}.tmp-${randomUUID()}`);
    await copyDeps(args.laneDir, staging);
    await writeFile(join(staging, MARKER), hash);
    if (await exists(cacheDir) && !(await isComplete(cacheDir))) {
      await rm(cacheDir, { recursive: true, force: true }); // leftover from a crash before the marker
    }
    try {
      await rename(staging, cacheDir);
    } catch {
      if (!(await isComplete(cacheDir))) throw new Error(`cannot publish dependency cache entry ${hash}`);
      await rm(staging, { recursive: true, force: true }); // a concurrent publisher won
    }
    await prune(depsDir, hash, maxEntries);
    return { status: "installed", hash };
  } catch (e) {
    return { status: "error", hash, error: (e as Error).message };
  } finally {
    await release();
  }
}
