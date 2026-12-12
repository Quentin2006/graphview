import { lstat, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { dataRoot, projectDataDir } from "./engine/paths.ts";
import type { Projects } from "./projects.ts";

export interface StorageReport {
  bytes: { lanes: number; uploads: number; images: number; checkpoints: number; orphanedProjects: number; total: number };
  cleanup: { id: string; bytes: number }[];
}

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

// Cleanup is deliberately limited to inactive data for missing projects.
export async function storageReport(projects: Pick<Projects, "list">): Promise<StorageReport> {
  const root = dataRoot();
  const registered = await projects.list();
  const liveProjectIds = new Set(registered.filter((p) => !p.missing).map((p) => p.id));
  let lanes = 0;
  let checkpoints = 0;
  let uploads = 0, images = 0;
  for (const p of registered) {
    const base = projectDataDir(p.path);
    const laneRoot = join(base, "lanes", p.id);
    lanes += await dirBytes(laneRoot) + await dirBytes(join(base, "worktrees"));
    for (const graphDir of await immediateDirs(laneRoot)) for (const laneDir of await immediateDirs(graphDir)) {
      checkpoints += await dirBytes(join(laneDir, ".git", "objects"));
    }
    uploads += await dirBytes(join(base, "uploads"));
    images += await dirBytes(join(base, "images"));
  }
  lanes = Math.max(0, lanes - checkpoints);
  const cleanup: StorageReport["cleanup"] = [];
  let orphanedProjects = 0;
  for (const dir of await immediateDirs(root)) {
    const id = dir.slice(dir.lastIndexOf("/") + 1);
    if (!/^[0-9a-f]{16}$/.test(id) || liveProjectIds.has(id)) continue;
    const bytes = await dirBytes(dir);
    orphanedProjects += bytes;
    // An engine holds this lock while it can be running. Never remove a locked directory.
    try { await stat(join(dir, "graphview.lock")); } catch { cleanup.push({ id, bytes }); }
  }
  const byteTotals = { lanes, uploads, images, checkpoints, orphanedProjects };
  return { bytes: { ...byteTotals, total: Object.values(byteTotals).reduce((a, b) => a + b, 0) }, cleanup };
}

export async function collectOrphanedProjectData(projects: Pick<Projects, "list">, dryRun: boolean): Promise<StorageReport> {
  const before = await storageReport(projects);
  if (!dryRun) {
    const root = dataRoot();
    const existing = new Set((await projects.list()).filter((p) => !p.missing).map((p) => p.id));
    for (const item of before.cleanup) {
      if (existing.has(item.id)) continue;
      const path = join(root, item.id);
      // Recheck the lock immediately before deletion; a running engine must be left untouched.
      try { await stat(join(path, "graphview.lock")); continue; } catch {}
      const s = await lstat(path).catch(() => null);
      if (s?.isDirectory() && !s.isSymbolicLink()) await rm(path, { recursive: true, force: true });
    }
  }
  return storageReport(projects);
}
