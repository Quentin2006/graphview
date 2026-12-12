// The global sweep deletes old run roots: these tests cover what it may and may not remove.
import { existsSync, mkdtempSync, renameSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createRunRoot, MAX_RUN_ROOT_AGE_MS, pidAlive, sweepStaleRunRoots } from "./global-setup.ts";
import { KEEP_MARKER } from "./tmp.ts";

// Not a real process: the largest pid_t can never be running, so roots named with it look abandoned.
const DEAD_PID = 2 ** 31 - 1;

let sandbox: string;

beforeEach(() => {
  sandbox = mkdtempSync(join(tmpdir(), "gv-sweep-test-"));
});

afterEach(() => {
  rmSync(sandbox, { recursive: true, force: true });
});

function runRoot(pid: number): string {
  return mkdtempSync(join(sandbox, `gv-test-run-${pid}-`));
}

describe("sweepStaleRunRoots", () => {
  it("removes roots whose owner pid is dead", () => {
    const dead = runRoot(DEAD_PID);
    expect(pidAlive(DEAD_PID)).toBe(false);

    sweepStaleRunRoots(sandbox);

    expect(existsSync(dead)).toBe(false);
  });

  it("keeps roots whose owner pid is alive", () => {
    const live = runRoot(process.pid);

    sweepStaleRunRoots(sandbox);

    expect(existsSync(live)).toBe(true);
  });

  it("keeps a GV_TEST_KEEP_TMP root across a later run's sweep", () => {
    process.env.GV_TEST_KEEP_TMP = "1";
    let kept: string;
    try {
      kept = createRunRoot(sandbox);
    } finally {
      delete process.env.GV_TEST_KEEP_TMP;
    }
    expect(existsSync(join(kept, KEEP_MARKER))).toBe(true);
    // The run that created it is gone now: rename it to a dead pid as if its owner had exited.
    const dead = join(sandbox, `gv-test-run-${DEAD_PID}-kept`);
    renameSync(kept, dead);

    sweepStaleRunRoots(sandbox);

    expect(existsSync(dead)).toBe(true);
  });

  it("removes an old root even when its pid was reused by a live process", () => {
    const reused = runRoot(process.pid);
    const old = new Date(Date.now() - MAX_RUN_ROOT_AGE_MS - 60_000);
    utimesSync(reused, old, old);

    sweepStaleRunRoots(sandbox);

    expect(existsSync(reused)).toBe(false);
  });
});
