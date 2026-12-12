import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./server/testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// The merge job is the only place the sharded coverage gate runs, so without thresholds a
// coverage regression (e.g. deleted tests) still passes. This guards that gate.
//
// Pinned floor: the ratchet values committed with Q-138, set just below the then-measured
// baseline (65.4/57.99/54.04/71.54). Raise them as coverage grows; never lower them.
const FLOOR = { statements: 63, branches: 56, functions: 52, lines: 69 } as const;
const thresholds = JSON.parse(readFileSync(new URL("../coverage-thresholds.json", import.meta.url), "utf8")) as Record<string, unknown>;

const METRICS = ["statements", "branches", "functions", "lines"] as const;

// Returns one message per problem, so a failure names every bad metric at once and a test
// can prove that a lowered threshold is rejected.
function thresholdViolations(thresholds: Record<string, unknown> | undefined): string[] {
  if (!thresholds) return ["coverage thresholds are missing"];
  return METRICS.flatMap((metric) => {
    const value = thresholds[metric];
    const floor = FLOOR[metric];
    if (typeof value !== "number") return [`${metric} threshold is missing`];
    if (value < floor) return [`${metric} threshold ${value} is below the floor ${floor}; raise coverage, never lower the threshold`];
    if (value > 100) return [`${metric} threshold ${value} is above 100`];
    return [];
  });
}

describe("coverage gate", () => {
  it("enforces statement, branch, function and line thresholds at or above the ratchet floor", () => {
    expect(thresholdViolations(thresholds)).toEqual([]);
  });

  it("fails when a threshold is lowered below the floor", () => {
    for (const metric of METRICS) {
      expect(thresholdViolations({ ...FLOOR, [metric]: FLOOR[metric] - 1 }), metric).not.toEqual([]);
    }
    // The reviewer's case: every threshold present but set to 1% must still fail.
    expect(thresholdViolations({ statements: 1, branches: 1, functions: 1, lines: 1 })).toHaveLength(METRICS.length);
  });

  it("fails when thresholds are missing", () => {
    expect(thresholdViolations(undefined)).not.toEqual([]);
    expect(thresholdViolations({ statements: 63 })).toHaveLength(METRICS.length - 1);
  });
});

// The merge job runs this on the merged shard totals; prove it fails closed below the floor.
const checkScript = fileURLToPath(new URL("../scripts/check-coverage.mjs", import.meta.url));

function mergedCoverageFile(count: number): string {
  const dir = mkdtempSync(join(tmpdir(), "check-coverage-"));
  const path = join(dir, "coverage-final.json");
  const statementMap: Record<string, unknown> = {}, s: Record<string, number> = {};
  const fnMap: Record<string, unknown> = {}, f: Record<string, number> = {};
  const branchMap: Record<string, unknown> = {}, b: Record<string, number[]> = {};
  for (let i = 0; i < 4; i++) {
    statementMap[i] = { start: { line: i + 1, column: 0 }, end: { line: i + 1, column: 1 } };
    fnMap[i] = { name: `f${i}`, line: i + 1, loc: {} };
    branchMap[i] = { type: "if", line: i + 1, locations: [] };
    s[i] = count; f[i] = count; b[i] = [count, count];
  }
  writeFileSync(path, JSON.stringify({ "/repo/a.ts": { path: "/repo/a.ts", statementMap, branchMap, fnMap, s, f, b } }));
  return path;
}

describe("merged coverage check", () => {
  it("passes at 100% and fails below the thresholds", () => {
    expect(spawnSync(process.execPath, [checkScript, mergedCoverageFile(1)]).status).toBe(0);
    expect(spawnSync(process.execPath, [checkScript, mergedCoverageFile(0)]).status).toBe(1);
  });

  it("fails closed on an empty merged report", () => {
    const path = join(mkdtempSync(join(tmpdir(), "check-coverage-")), "coverage-final.json");
    writeFileSync(path, "{}");
    expect(spawnSync(process.execPath, [checkScript, path]).status).toBe(1);
  });
});
