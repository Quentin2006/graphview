import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

/** SQLite maintenance is deliberately conservative: VACUUM runs only when at least 32 MiB
 * and 20% of the file are free pages. PRAGMA optimize is cheap and safe to run every time. */
export async function maintainSqliteDatabase(path: string): Promise<{ optimized: true; vacuumed: boolean; bytesBefore: number; bytesAfter: number }> {
  const bytesBefore = (await stat(path)).size;
  const db = new DatabaseSync(path, { timeout: 5_000 });
  let vacuumed = false;
  try {
    db.exec("PRAGMA optimize");
    const pageCount = Number(db.prepare("PRAGMA page_count").get()?.page_count ?? 0);
    const freePages = Number(db.prepare("PRAGMA freelist_count").get()?.freelist_count ?? 0);
    const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size ?? 0);
    const freeBytes = freePages * pageSize;
    if (freeBytes >= 32 * 1024 * 1024 && pageCount > 0 && freePages / pageCount >= 0.2) {
      db.exec("VACUUM");
      vacuumed = true;
    }
    db.exec("PRAGMA optimize");
  } finally {
    db.close();
  }
  return { optimized: true, vacuumed, bytesBefore, bytesAfter: (await stat(path)).size };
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
    const result = await maintainSqliteDatabase(join(dataDir, "graphview.sqlite"));
    await writeFile(marker, String(Date.now()), { mode: 0o600 });
    return result;
  })();
  startupJobs.set(dataDir, job);
  try { return await job; }
  finally { startupJobs.delete(dataDir); }
}
