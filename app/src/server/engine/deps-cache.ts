// Shared dependency cache for host lane clones (E1 / BUG-6).
// Keyed by sha256 over every paired package.json+package-lock.json governing the lane
// (the lane root and its first-level subdirs, e.g. app/) under <dataDir>/deps/<hash>/.
// Cache hits are COPIES, not the symlinks linkDeps makes for legacy forks: lanes commit
// with plain `git add -A`, which would record an outside-pointing symlink as a change,
// and a shared symlink would let one lane's install mutate every other lane.
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { copyFile, cp, lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { acquireFileLock } from "./filelock.ts";
import { findNodeModules } from "./worktree.ts";

const execFileAsync = promisify(execFile);
const MARKER = ".complete";
const TREE_MARKER = ".gv-deps-complete";
const DEFAULT_MAX_ENTRIES = 3;
const LOCK_WAIT_MS = 600_000;

export type DepsResult =
  | { status: "none" | "present" | "hit" | "installed"; hash?: string }
  | { status: "error"; hash?: string; error: string };

interface InstallRoot {
  rel: string; // "" for the lane root, else a first-level subdir such as "app"
  lock: Buffer;
  pkg: Buffer;
}

/** Dirs (lane root + first-level subdirs) with BOTH package.json and package-lock.json. */
async function installRoots(laneDir: string): Promise<InstallRoot[]> {
  const rels = [""];
  for (const e of await readdir(laneDir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") rels.push(e.name);
  }
  const roots: InstallRoot[] = [];
  for (const rel of rels.sort()) {
    const dir = rel ? join(laneDir, rel) : laneDir;
    const [lock, pkg] = await Promise.all([
      readFile(join(dir, "package-lock.json")).catch(() => null),
      readFile(join(dir, "package.json")).catch(() => null),
    ]);
    if (lock && pkg) roots.push({ rel, lock, pkg });
  }
  return roots;
}

function hashRoots(roots: InstallRoot[]): string {
  const h = createHash("sha256");
  h.update(process.version).update("\0"); // native deps differ across Node versions
  for (const r of roots) h.update(r.rel).update("\0").update(r.lock).update("\0").update(r.pkg).update("\0");
  return h.digest("hex");
}

/** Cache key for a lane tree, or null when no paired manifests govern it. */
export async function lockfileHash(laneDir: string): Promise<string | null> {
  const roots = await installRoots(laneDir);
  return roots.length ? hashRoots(roots) : null;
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

/**
 * A lane tree is complete only when its marker names the expected cache hash —
 * a marker alone is not enough, or a rewound lane keeps stale node_modules
 * after a lockfile change.
 */
const treeComplete = async (treeDir: string, hash: string): Promise<boolean> =>
  (await readFile(join(treeDir, TREE_MARKER), "utf8").catch(() => "")).trim() === hash;

async function treesComplete(laneDir: string, trees: string[], hash: string): Promise<boolean> {
  if (!trees.length) return false;
  for (const t of trees) if (!(await treeComplete(join(laneDir, t), hash))) return false;
  return true;
}

const STALE_TMP_MS = 60 * 60 * 1000;

/**
 * Sweep temp dirs left by a hard-killed run. Age-bounded so a live (slow) copy
 * is never pulled out from under its owner; when `lockHash` parses a hash out
 * of the name, an entry whose lock is held is likewise left alone.
 */
async function sweepStaleTemps(
  dir: string,
  match: (name: string) => boolean,
  lockDir?: string,
  lockHash?: (name: string) => string | undefined,
): Promise<void> {
  const cutoff = Date.now() - STALE_TMP_MS;
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!match(name)) continue;
    const path = join(dir, name);
    const st = await stat(path).catch(() => null);
    if (!st || st.mtimeMs > cutoff) continue;
    let release: (() => Promise<void>) | undefined;
    const hash = lockDir && lockHash ? lockHash(name) : undefined;
    if (hash) {
      try {
        release = await acquireFileLock(join(lockDir!, `${hash}.lock`), { waitMs: 0 });
      } catch {
        continue; // publisher still working on it
      }
    }
    try {
      await rm(path, { recursive: true, force: true });
    } catch {
      // best effort
    } finally {
      await release?.().catch(() => {});
    }
  }
}

/**
 * Copy each tree atomically: fully copy to a temp dir, stamp the hash marker,
 * then rename into place, so an interrupted copy can never leave a partial
 * tree that looks present. Incomplete destinations are replaced; the temp
 * dir is always cleaned up on the normal path (sweepStaleTemps handles kills).
 * `tmpBase` keeps lane copies outside the lane worktree, where a leftover
 * `.gv-tmp-*` dir could be picked up by `git add -A`. On a cross-device
 * rename the marker is written only after the copy lands.
 */
async function copyDeps(
  fromDir: string,
  toDir: string,
  trees: string[],
  hash: string,
  tmpBase?: string,
): Promise<void> {
  for (const rel of trees) {
    const dest = join(toDir, rel);
    if (await treeComplete(dest, hash)) continue;
    if (await exists(dest)) await rm(dest, { recursive: true, force: true });
    await mkdir(dirname(dest), { recursive: true });
    const tmpParent = tmpBase ?? dirname(dest);
    await mkdir(tmpParent, { recursive: true });
    const tmp = join(tmpParent, `.gv-tmp-${basename(dest)}-${randomUUID()}`);
    try {
      // verbatimSymlinks: keep relative links (.bin/*, workspace links) relative —
      // otherwise fs.cp rewrites them absolute into the source tree, and the copy
      // breaks when that source lane/cache entry goes away.
      await cp(join(fromDir, rel), tmp, { recursive: true, verbatimSymlinks: true });
      await rm(join(tmp, TREE_MARKER), { force: true });
      await writeFile(join(tmp, TREE_MARKER), hash);
      try {
        await rename(tmp, dest);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
        await rm(join(tmp, TREE_MARKER), { force: true });
        await cp(tmp, dest, { recursive: true, verbatimSymlinks: true });
        await writeFile(join(dest, TREE_MARKER), hash);
      }
    } finally {
      await rm(tmp, { recursive: true, force: true }).catch(() => {});
    }
  }
}

/** Complete only when the marker names this entry (guards stale/corrupt leftovers). */
async function isComplete(cacheDir: string, hash: string): Promise<boolean> {
  return (await readFile(join(cacheDir, MARKER), "utf8").catch(() => "")).trim() === hash;
}

/**
 * Drop oldest complete entries past the cap. An entry whose <hash>.lock is held is being
 * copied from (or published) right now, so it is skipped — never pulled out mid-copy.
 */
async function prune(depsDir: string, keep: string, maxEntries: number): Promise<void> {
  const entries: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of await readdir(depsDir).catch(() => [] as string[])) {
    if (!/^[0-9a-f]{64}$/.test(name) || name === keep) continue;
    const dir = join(depsDir, name);
    if (!(await isComplete(dir, name))) continue;
    entries.push({ name, mtimeMs: (await stat(dir).catch(() => null))?.mtimeMs ?? 0 });
  }
  entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const e of entries.slice(0, Math.max(0, entries.length + 1 - maxEntries))) {
    let release: (() => Promise<void>) | undefined;
    try {
      release = await acquireFileLock(join(depsDir, `${e.name}.lock`), { waitMs: 0 });
    } catch {
      continue; // in use by a lane copying/publishing it
    }
    try {
      const dir = join(depsDir, e.name);
      if (await isComplete(dir, e.name)) await rm(dir, { recursive: true, force: true });
    } catch {
      // best effort
    } finally {
      await release().catch(() => {});
    }
  }
}

const defaultInstall = async (dir: string): Promise<void> => {
  await execFileAsync("npm", ["ci"], { cwd: dir, timeout: 600_000, maxBuffer: 64 * 1024 * 1024 });
};

/**
 * Preflight for a host lane with no complete node_modules: copy from the cache on a hit,
 * otherwise `npm ci` once per governing manifest dir (under a cross-process lock) into a
 * sibling staging dir, swapped into the lane only on success so a failed install leaves
 * any existing lane deps intact, and populate the cache by staging a copy and
 * atomically renaming it into place.
 * Best-effort by contract: this never throws — failures return "error" so lane prep
 * proceeds and the agent can install itself.
 */
export async function ensureLaneDeps(args: {
  laneDir: string;
  dataDir: string;
  install?: (dir: string) => Promise<void>;
  maxEntries?: number;
}): Promise<DepsResult> {
  let hash: string | undefined;
  let staging: string | undefined;
  try {
    const roots = await installRoots(args.laneDir);
    if (!roots.length) return { status: "none" };
    hash = hashRoots(roots);
    const trees = roots.map((r) => (r.rel ? join(r.rel, "node_modules") : "node_modules"));
    const depsDir = join(args.dataDir, "deps");
    const cacheDir = join(depsDir, hash);
    const maxEntries = args.maxEntries ?? DEFAULT_MAX_ENTRIES;
    await mkdir(depsDir, { recursive: true });
    // Sweep hard-kill leftovers on EVERY call — including the "present" fast
    // path below, or a ready lane would never get its stale temps cleaned:
    // publish stagings and lane-copy temps in the cache, plus any legacy
    // lane-local temps / install stagings a hard-killed run left behind.
    await sweepStaleTemps(depsDir, (n) => n.includes(".tmp-"), depsDir, (n) => {
      const h = n.split(".tmp-")[0]!;
      return /^[0-9a-f]{64}$/.test(h) ? h : undefined;
    }).catch(() => {});
    await sweepStaleTemps(join(depsDir, ".lane-tmp"), (n) => n.startsWith(".gv-tmp-")).catch(() => {});
    for (const root of roots) {
      const scanDir = root.rel ? join(args.laneDir, root.rel) : args.laneDir;
      await sweepStaleTemps(scanDir, (n) => n.startsWith(".gv-tmp-") || n.startsWith(".gv-install-")).catch(() => {});
      if (!root.rel) {
        // Root installs stage as siblings of the lane, outside it.
        await sweepStaleTemps(dirname(args.laneDir), (n) => n.startsWith(".gv-install-")).catch(() => {});
      }
    }
    if (await treesComplete(args.laneDir, trees, hash)) return { status: "present", hash };
    // Readers copy under this same per-hash lock, so prune (below) can skip busy entries
    // and a publisher can never rename over an entry mid-copy.
    const release = await acquireFileLock(join(depsDir, `${hash}.lock`), { waitMs: LOCK_WAIT_MS }).catch(
      (e: Error) => e,
    );
    if (release instanceof Error) return { status: "error", hash, error: release.message };
    try {
      if (await treesComplete(args.laneDir, trees, hash)) return { status: "present", hash };
      if (await isComplete(cacheDir, hash)) {
        const cached = await nodeModulesIn(cacheDir);
        if (trees.every((t) => cached.includes(t))) {
          await copyDeps(cacheDir, args.laneDir, trees, hash, join(depsDir, ".lane-tmp"));
          if (await treesComplete(args.laneDir, trees, hash)) return { status: "hit", hash };
          return { status: "error", hash, error: "cache copy did not complete" };
        }
        // Marker is fine but a tree is missing: don't trust it, reinstall below.
      }
      const install = args.install ?? defaultInstall;
      // Install into a staging dir and swap into the lane only on success:
      // `npm ci` wipes node_modules first, so installing in place would leave
      // the lane with nothing (not even its previous deps) on failure. The
      // staging dir is a sibling of the manifest dir, so `../` file: deps
      // resolve against the same parent as the real dir; only manifests
      // (package.json/lock, .npmrc) are copied in. shortcut: workspace member
      // manifests are not copied, so a workspace install may still fail here —
      // it then fails as "error" with the lane untouched, as before.
      for (const [i, root] of roots.entries()) {
        if (await treeComplete(join(args.laneDir, trees[i]!), hash)) continue;
        const dir = root.rel ? join(args.laneDir, root.rel) : args.laneDir;
        if (!(await exists(join(dir, "package.json")))) {
          return { status: "error", hash, error: `no package.json in ${dir} for npm ci` };
        }
        let stageDir = join(dirname(dir), `.gv-install-${basename(dir)}-${randomUUID()}`);
        try {
          await mkdir(stageDir, { recursive: true });
        } catch {
          stageDir = join(depsDir, ".lane-tmp", `.gv-install-${randomUUID()}`);
          await mkdir(stageDir, { recursive: true });
        }
        try {
          await copyFile(join(dir, "package.json"), join(stageDir, "package.json"));
          await copyFile(join(dir, "package-lock.json"), join(stageDir, "package-lock.json"));
          if (await exists(join(dir, ".npmrc"))) await copyFile(join(dir, ".npmrc"), join(stageDir, ".npmrc"));
          await install(stageDir);
          const entries = await readdir(join(stageDir, "node_modules")).catch(() => [] as string[]);
          if (!entries.length) return { status: "error", hash, error: "install produced no node_modules" };
          // copyDeps stamps the marker and renames atomically into place.
          await copyDeps(stageDir, dir, ["node_modules"], hash, join(depsDir, ".lane-tmp"));
        } finally {
          await rm(stageDir, { recursive: true, force: true }).catch(() => {});
        }
      }
      for (const t of trees) {
        if (!(await treeComplete(join(args.laneDir, t), hash))) {
          return { status: "error", hash, error: "install did not complete every tree" };
        }
      }
      staging = join(depsDir, `${hash}.tmp-${randomUUID()}`);
      await copyDeps(args.laneDir, staging, trees, hash);
      await writeFile(join(staging, MARKER), hash);
      if ((await exists(cacheDir)) && !(await isComplete(cacheDir, hash))) {
        await rm(cacheDir, { recursive: true, force: true }); // leftover from a crash before the marker
      }
      try {
        await rename(staging, cacheDir);
        staging = undefined;
      } catch {
        if (!(await isComplete(cacheDir, hash))) throw new Error(`cannot publish dependency cache entry ${hash}`);
        // a concurrent publisher won; the finally below removes our staging dir
      }
      await prune(depsDir, hash, maxEntries);
      return { status: "installed", hash };
    } catch (e) {
      return { status: "error", hash, error: (e as Error).message };
    } finally {
      await release().catch(() => {});
      if (staging) await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  } catch (e) {
    return { status: "error", ...(hash ? { hash } : {}), error: (e as Error).message };
  }
}
