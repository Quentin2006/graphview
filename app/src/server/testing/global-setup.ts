// Vitest global setup: create one temp root for the whole run and remove it in teardown, so test temp
// dirs cannot leak even when a worker is killed. Also sweeps run roots left by earlier killed runs
// (pid-tagged names whose owner process is gone).
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTmpTree } from "./tmp.ts";

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function sweepStaleRunRoots(): void {
  let names: string[];
  try {
    names = readdirSync(tmpdir());
  } catch {
    return;
  }
  for (const name of names) {
    const match = /^gv-test-run-(\d+)-/.exec(name);
    if (match && !pidAlive(Number(match[1]))) removeTmpTree(join(tmpdir(), name));
  }
}

export default function setup(): () => void {
  sweepStaleRunRoots();
  const root = mkdtempSync(join(tmpdir(), `gv-test-run-${process.pid}-`));
  process.env.GV_TEST_TMP_ROOT = root;
  return () => {
    delete process.env.GV_TEST_TMP_ROOT;
    if (process.env.GV_TEST_KEEP_TMP) return;
    removeTmpTree(root);
    sweepStaleRunRoots();
  };
}
