// Shared temp-dir root for tests. Every suite temp dir goes under one per-worker dir inside the per-run
// root that global-setup.ts creates (GV_TEST_TMP_ROOT), so setup.ts can delete the worker dir in afterAll
// and the global teardown deletes the whole run root even if a worker was killed mid-suite.
// Set GV_TEST_KEEP_TMP=1 to keep dirs around when debugging a failing test.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Marker inside a run root kept by GV_TEST_KEEP_TMP; global-setup's sweep never removes a marked root.
export const KEEP_MARKER = ".keep";

let workerRoot: string | undefined;

export function testTmpRoot(): string {
  if (workerRoot && existsSync(workerRoot)) return workerRoot;
  const runRoot = process.env.GV_TEST_TMP_ROOT;
  if (runRoot) {
    mkdirSync(runRoot, { recursive: true });
    workerRoot = mkdtempSync(join(runRoot, "gv-test-worker-"));
  } else {
    // No global setup (e.g. a test file run outside the vitest config): root in tmpdir, pid-tagged so the
    // next run's global setup can sweep it once this process is gone.
    workerRoot = mkdtempSync(join(tmpdir(), `gv-test-run-${process.pid}-`));
    if (process.env.GV_TEST_KEEP_TMP) writeFileSync(join(workerRoot, KEEP_MARKER), "");
  }
  return workerRoot;
}

/** Drop-in replacement for mkdtempSync(join(tmpdir(), prefix)) that stays inside the managed root. */
export function tmpDir(prefix = "gv-test-"): string {
  const safe = prefix.replace(/[^a-zA-Z0-9._-]/g, "-");
  return mkdtempSync(join(testTmpRoot(), safe.endsWith("-") ? safe : `${safe}-`));
}

export function removeTmpTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Best effort: a still-running child (git/server) can hold files briefly; the global teardown retries.
  }
}

export function cleanupTestTmp(): void {
  if (process.env.GV_TEST_KEEP_TMP) return;
  if (workerRoot) removeTmpTree(workerRoot);
  workerRoot = undefined;
}
