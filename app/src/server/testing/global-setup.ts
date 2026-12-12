// Vitest global setup: create one temp root for the whole run and remove it in teardown, so test temp
// dirs cannot leak even when a worker is killed. Also sweeps run roots left by earlier killed runs
// (pid-tagged names whose owner process is gone).
import { existsSync, mkdtempSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_MARKER, removeTmpTree } from "./tmp.ts";

// A root this old is stale even if its pid is alive: the pid was probably reused by another process.
export const MAX_RUN_ROOT_AGE_MS = 24 * 60 * 60 * 1000;

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function rootTooOld(root: string): boolean {
  try {
    return Date.now() - statSync(root).mtimeMs > MAX_RUN_ROOT_AGE_MS;
  } catch {
    return false;
  }
}

export function sweepStaleRunRoots(base = tmpdir()): void {
  let names: string[];
  try {
    names = readdirSync(base);
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^gv-test-run-(\d+)-/.exec(name);
    if (!match) continue;
    const root = join(base, name);
    // GV_TEST_KEEP_TMP roots are for debugging: never sweep them, however old or dead they look.
    if (existsSync(join(root, KEEP_MARKER))) continue;
    if (!pidAlive(Number(match[1])) || rootTooOld(root)) removeTmpTree(root);
  }
}

export function createRunRoot(base = tmpdir()): string {
  const root = mkdtempSync(join(base, `gv-test-run-${process.pid}-`));
  if (process.env.GV_TEST_KEEP_TMP) writeFileSync(join(root, KEEP_MARKER), "");
  return root;
}

export default function setup(): () => void {
  sweepStaleRunRoots();
  const root = createRunRoot();
  process.env.GV_TEST_TMP_ROOT = root;
  return () => {
    delete process.env.GV_TEST_TMP_ROOT;
    if (process.env.GV_TEST_KEEP_TMP) return;
    removeTmpTree(root);
    sweepStaleRunRoots();
  };
}
