import { createHash } from "node:crypto";
import { lstat, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { acquireFileLock } from "./engine/filelock.ts";
import { dataRoot, projectDataDir } from "./engine/paths.ts";
import type { Projects } from "./projects.ts";

export interface StorageReport {
  bytes: { lanes: number; uploads: number; images: number; checkpoints: number; databases: number; orphanedProjects: number; total: number };
  cleanup: { id: string; bytes: number }[];
  /** Orphan directories actually removed by a non-dry-run cleanup. */
  removed: { id: string; bytes: number }[];
  /** Orphan directories a cleanup could not remove, with the reason. */
  errors: { id: string; error: string }[];
  graphs: { projectId: string; graph: string; bytes: number }[];
  /** Binds `cleanup` to its ids and sizes; a confirm must send the same plan and token. */
  cleanupToken: string;
}

export interface CleanupPreview {
  cleanup: readonly { id: string; bytes: number }[];
  cleanupToken: string;
}

export const cleanupPlanToken = (plan: readonly { id: string; bytes: number }[]): string =>
  createHash("sha256").update(plan.map(({ id, bytes }) => `${id}:${bytes}`).sort().join("\n")).digest("hex");

const dirBytes = async (path: string): Promise<number> => {
  let s;
  try { s = await lstat(path); } catch { return 0; }
  if (s.isSymbolicLink()) return 0;
  if (s.isFile()) return s.size;
  if (!s.isDirectory()) return 0;
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) total += await dirBytes(join(path, entry.name));
  return total;
};

async function immediateDirs(path: string): Promise<string[]> {
  return (await readdir(path, { withFileTypes: true }).catch(() => []))
    .filter((e) => e.isDirectory() && !e.isSymbolicLink()).map((e) => join(path, e.name));
}

async function hasPersistedRunData(path: string): Promise<boolean> {
  for (const name of ["graphview.sqlite", "graphview.sqlite-wal", "graphview.sqlite-shm", "lanes", "worktrees"]) {
    if (await lstat(join(path, name)).then(() => true, () => false)) return true;
  }
  return false;
}

// Cleanup is deliberately limited to inactive data for missing projects.
export async function storageReport(projects: Pick<Projects, "list">): Promise<StorageReport> {
  const root = dataRoot();
  const registered = await projects.list();
  // A missing directory remains registered and must never be treated as an orphan.
  const registeredProjectIds = new Set(registered.map((p) => p.id));
  let lanes = 0;
  let checkpoints = 0;
  let uploads = 0, images = 0, databases = 0;
  const graphs: StorageReport["graphs"] = [];
  for (const p of registered) {
    // For a temporarily missing/moved source folder, use the stable registered id to find its
    // data directory. This also avoids projectDataDir's realpath fallback changing symlink ids.
    const base = p.missing ? join(root, p.id) : projectDataDir(p.path);
    const laneRoot = join(base, "lanes", p.id);
    lanes += await dirBytes(laneRoot) + await dirBytes(join(base, "worktrees"));
    for (const graphDir of await immediateDirs(laneRoot)) {
      let checkpointBytes = 0;
      for (const laneDir of await immediateDirs(graphDir)) checkpointBytes += await dirBytes(join(laneDir, ".git", "objects"));
      checkpoints += checkpointBytes;
      graphs.push({ projectId: p.id, graph: graphDir.slice(graphDir.lastIndexOf("/") + 1), bytes: Math.max(0, await dirBytes(graphDir) - checkpointBytes) });
    }
    uploads += await dirBytes(join(base, "uploads"));
    images += await dirBytes(join(base, "images"));
    for (const file of ["graphview.sqlite", "graphview.sqlite-wal", "graphview.sqlite-shm"]) databases += await dirBytes(join(base, file));
  }
  lanes = Math.max(0, lanes - checkpoints);
  const cleanup: StorageReport["cleanup"] = [];
  let orphanedProjects = 0;
  for (const dir of await immediateDirs(root)) {
    const id = dir.slice(dir.lastIndexOf("/") + 1);
    if (!/^[0-9a-f]{16}$/.test(id) || registeredProjectIds.has(id)) continue;
    const bytes = await dirBytes(dir);
    orphanedProjects += bytes;
    // An engine holds this lock while it can be running. Persisted databases or lane trees can
    // contain a paused run or its current checkpoint, so preserve those even when the engine is stopped.
    let locked = false;
    try { await stat(join(dir, "graphview.lock")); locked = true; } catch {}
    const persistedRunData = await hasPersistedRunData(dir);
    if (!locked && !persistedRunData) cleanup.push({ id, bytes });
  }
  const byteTotals = { lanes, uploads, images, checkpoints, databases, orphanedProjects };
  return {
    bytes: { ...byteTotals, total: Object.values(byteTotals).reduce((a, b) => a + b, 0) },
    cleanup, removed: [], errors: [], graphs, cleanupToken: cleanupPlanToken(cleanup),
  };
}

const isRegistered = async (projects: Pick<Projects, "list">, id: string): Promise<boolean> =>
  (await projects.list()).some((p) => p.id === id);

export async function collectOrphanedProjectData(
  projects: Pick<Projects, "list">,
  dryRun: boolean,
  preview: CleanupPreview = { cleanup: [], cleanupToken: cleanupPlanToken([]) },
  log: (message: string) => void = (message) => console.log(`[graphview] ${message}`),
): Promise<StorageReport> {
  const removed: StorageReport["removed"] = [];
  const errors: StorageReport["errors"] = [];
  if (!dryRun) {
    if (cleanupPlanToken(preview.cleanup) !== preview.cleanupToken) throw new Error("cleanup preview token does not match its plan");
    const root = dataRoot();
    // Delete exactly the plan the user confirmed, never a newly recomputed one. Each item is
    // revalidated under the project lock and skipped if it changed since the preview.
    for (const item of preview.cleanup) {
      const path = join(root, item.id);
      // Recheck the registry per item: a project can be re-added while cleanup runs.
      if (await isRegistered(projects, item.id)) continue;
      const s = await lstat(path).catch(() => null);
      if (!s?.isDirectory() || s.isSymbolicLink()) continue;
      let release: (() => Promise<void>) | null = null;
      try {
        // Hold the project's engine lock so a run cannot start between these checks and rm.
        release = await acquireFileLock(join(path, "graphview.lock"), { waitMs: 0 });
      } catch {
        continue; // an engine holds the lock
      }
      try {
        // Recheck under the lock: add() or an engine start may have raced the first check.
        if (await isRegistered(projects, item.id)) continue;
        if (await hasPersistedRunData(path)) continue;
        // Our own lock file is the only new content; anything else means the directory changed
        // after the preview, so refuse rather than delete something the user did not see.
        const lockBytes = await lstat(join(path, "graphview.lock")).then((lock) => lock.size, () => 0);
        const currentBytes = Math.max(0, await dirBytes(path) - lockBytes);
        if (currentBytes !== item.bytes) {
          const message = `changed since preview (${item.bytes} bytes previewed, ${currentBytes} now)`;
          errors.push({ id: item.id, error: message });
          log(`kept orphaned project data ${item.id}: ${message}`);
          continue;
        }
        await rm(path, { recursive: true, force: true });
        removed.push(item);
        log(`removed orphaned project data ${item.id} (${item.bytes} bytes)`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push({ id: item.id, error: message });
        log(`could not remove orphaned project data ${item.id}: ${message}`);
      } finally {
        await release();
      }
    }
  }
  return { ...(await storageReport(projects)), removed, errors };
}
