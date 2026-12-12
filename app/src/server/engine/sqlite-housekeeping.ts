import { statfsSync } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** SQLite maintenance is deliberately conservative: VACUUM runs only when at least 32 MiB
 * and 20% of the file are free pages, and there is at least one database's worth of free disk
 * space for its WAL output. VACUUM is synchronous, so callers must only enable it while idle.
 * Startup runs the cheap optimize pass only; explicit maintenance can opt into VACUUM. */
export async function maintainSqliteDatabase(
  path: string,
  options: { vacuum?: boolean } = {},
): Promise<{ optimized: true; vacuumed: boolean; bytesBefore: number; bytesAfter: number }> {
  const bytesBefore = await databaseBytes(path);
  const db = new DatabaseSync(path, { timeout: 100 });
  let vacuumed = false;
  try {
    db.exec("PRAGMA optimize");
    const pageCount = Number(db.prepare("PRAGMA page_count").get()?.page_count ?? 0);
    const freePages = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);
    const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size ?? 0);
    const freeBytes = freePages * pageSize;
    const disk = statfsSync(dirname(path));
    const availableBytes = disk.bavail * disk.bsize;
    if (options.vacuum !== false && freeBytes >= 32 * 1024 * 1024 && pageCount > 0 &&
      freePages / pageCount >= 0.2 && availableBytes >= Math.max(bytesBefore, 32 * 1024 * 1024)) {
      db.exec("VACUUM");
      // VACUUM in WAL mode writes compacted pages to the WAL. Truncate only after the checkpoint
      // has copied those pages into the main database file, so both the file and result reflect it.
      const checkpoint = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy?: number } | undefined;
      if (Number(checkpoint?.busy ?? 0) !== 0) throw new Error("SQLite WAL checkpoint is busy");
      vacuumed = true;
    }
    db.exec("PRAGMA optimize");
  } finally {
    db.close();
  }
  return { optimized: true, vacuumed, bytesBefore, bytesAfter: await databaseBytes(path) };
}

async function databaseBytes(path: string): Promise<number> {
  const size = async (file: string) => stat(file).then((s) => s.size).catch(() => 0);
  return (await size(path)) + (await size(`${path}-wal`));
}

/**
 * Per-project gate shared by run starts and storage maintenance: run starts hold a shared
 * lease for their whole call, maintenance takes it exclusively. Holding the exclusive lease
 * across the idle re-check and VACUUM makes that check atomic — a start that arrives while
 * maintenance is held waits instead of slipping into the gap between check and VACUUM.
 * No writer preference: a start already queued only waits for an active maintenance pass,
 * so nested start leases (startRun → createRunTask) cannot deadlock against a waiter.
 */
export interface StorageMaintenanceGate {
  acquireStart(): Promise<() => void>;
  acquireMaintenance(): Promise<() => void>;
}

export function createStorageMaintenanceGate(): StorageMaintenanceGate {
  let starts = 0;
  let maintenanceActive = false;
  const startWaiters: Array<() => void> = [];
  const maintenanceWaiters: Array<() => void> = [];
  const drain = (): void => {
    if (maintenanceActive) return;
    if (starts === 0 && maintenanceWaiters.length) {
      maintenanceActive = true;
      maintenanceWaiters.shift()!();
    } else if (!maintenanceWaiters.length) {
      while (startWaiters.length) { starts += 1; startWaiters.shift()!(); }
    }
  };
  const lease = (release: () => void): (() => void) => {
    let released = false;
    return () => { if (!released) { released = true; release(); } };
  };
  return {
    acquireStart: () => (maintenanceActive
      ? new Promise<() => void>((resolve) => startWaiters.push(() => resolve(lease(() => { starts -= 1; drain(); }))))
      : (starts += 1, Promise.resolve(lease(() => { starts -= 1; drain(); })))),
    acquireMaintenance: () => (!maintenanceActive && starts === 0 && !maintenanceWaiters.length
      ? (maintenanceActive = true, Promise.resolve(lease(() => { maintenanceActive = false; drain(); })))
      : new Promise<() => void>((resolve) => maintenanceWaiters.push(
        () => resolve(lease(() => { maintenanceActive = false; drain(); }))))),
  };
}

const STARTUP_INTERVAL_MS = 24 * 60 * 60_000;
const startupJobs = new Map<string, Promise<ReturnType<typeof maintainSqliteDatabase> extends Promise<infer T> ? T | null : never>>();

/** Run at most once a day per project. Explicit API requests bypass the startup throttle. */
export async function maintainSqliteDatabaseOnStartup(dataDir: string) {
  const running = startupJobs.get(dataDir);
  if (running) return running;
  const job = (async () => {
    const marker = join(dataDir, ".sqlite-housekeeping-last-run");
    try {
      const previous = Number(await readFile(marker, "utf8"));
      if (Number.isFinite(previous) && Date.now() - previous < STARTUP_INTERVAL_MS) return null;
    } catch { /* first run */ }
    // Runs may be resumed immediately after engine creation, and this synchronous pass blocks the
    // event loop. Keep startup work cheap and leave VACUUM to the idle-only housekeeping endpoint.
    const result = await maintainSqliteDatabase(join(dataDir, "graphview.sqlite"), { vacuum: false });
    await writeFile(marker, String(Date.now()), { mode: 0o600 });
    return result;
  })();
  startupJobs.set(dataDir, job);
  try { return await job; }
  finally { startupJobs.delete(dataDir); }
}
