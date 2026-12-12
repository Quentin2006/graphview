import { existsSync, mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createStorageMaintenanceGate, maintainSqliteDatabase, maintainSqliteDatabaseOnStartup } from "./sqlite-housekeeping.ts";

describe("SQLite housekeeping", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });

  it("vacuums substantial free space while preserving stored run data", async () => {
    dir = mkdtempSync(join(tmpdir(), "graphview-housekeeping-"));
    const path = join(dir, "graphview.sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("CREATE TABLE run_records (id INTEGER PRIMARY KEY, status TEXT, payload BLOB)");
    const insert = db.prepare("INSERT INTO run_records (status, payload) VALUES (?, ?)");
    for (let i = 0; i < 7_000; i++) insert.run(i === 0 ? "running" : "finished", Buffer.alloc(8_192, i % 255));
    db.exec("DELETE FROM run_records WHERE id > 1400");
    db.close();

    const result = await maintainSqliteDatabase(path);
    const check = new DatabaseSync(path, { readOnly: true });
    try {
      expect(result.vacuumed).toBe(true);
      expect(result.bytesAfter).toBeLessThan(result.bytesBefore / 2);
      expect(check.prepare("SELECT status FROM run_records WHERE id = 1").get()?.status).toBe("running");
      expect(Number(check.prepare("SELECT COUNT(*) AS n FROM run_records").get()?.n)).toBe(1400);
    } finally { check.close(); }
  });

  it("throttles startup maintenance across calls and runs again when its marker is removed", async () => {
    dir = mkdtempSync(join(tmpdir(), "graphview-housekeeping-startup-"));
    const path = join(dir, "graphview.sqlite");
    const db = new DatabaseSync(path);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE data (id INTEGER PRIMARY KEY, value TEXT)");
    db.close();

    const first = await maintainSqliteDatabaseOnStartup(dir);
    expect(first).toMatchObject({ optimized: true, vacuumed: false });
    const marker = join(dir, ".sqlite-housekeeping-last-run");
    expect(existsSync(marker)).toBe(true);
    expect(await maintainSqliteDatabaseOnStartup(dir)).toBeNull();

    unlinkSync(marker);
    expect(await maintainSqliteDatabaseOnStartup(dir)).toMatchObject({ optimized: true, vacuumed: false });
  });

  it("blocks run starts while maintenance is held, and maintenance while a start is held", async () => {
    const gate = createStorageMaintenanceGate();
    const tick = () => new Promise((r) => setTimeout(r, 10));
    const releaseMaintenance = await gate.acquireMaintenance();
    let started = false;
    const start = gate.acquireStart().then((release) => { started = true; return release; });
    await tick();
    expect(started).toBe(false);
    releaseMaintenance();
    const releaseStart = await start;
    expect(started).toBe(true);

    let maintained = false;
    const maintenance = gate.acquireMaintenance().then((release) => { maintained = true; return release; });
    await tick();
    expect(maintained).toBe(false);
    releaseStart();
    (await maintenance)();
  });

  it("does not vacuum databases without substantial reusable space", async () => {
    dir = mkdtempSync(join(tmpdir(), "graphview-housekeeping-"));
    const path = join(dir, "graphview.sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE live_run (id INTEGER PRIMARY KEY, status TEXT)");
    db.prepare("INSERT INTO live_run VALUES (1, 'paused')").run();
    db.close();

    const result = await maintainSqliteDatabase(path);
    expect(result.vacuumed).toBe(false);
    const check = new DatabaseSync(path, { readOnly: true });
    try { expect(check.prepare("SELECT status FROM live_run WHERE id = 1").get()?.status).toBe("paused"); }
    finally { check.close(); }
  });
});
