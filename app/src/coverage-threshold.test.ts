import { describe, expect, it } from "vitest";
import viteConfig from "../vite.config.ts";

// The CI coverage job is the only place coverage is measured, so without thresholds a
// coverage regression (e.g. deleted tests) still passes. This guards that gate.
//
// Pinned floor: the ratchet values committed with Q-138, set just below the then-measured
// baseline (65.4/57.99/54.04/71.54). Raise them as coverage grows; never lower them.
const FLOOR = { statements: 63, branches: 56, functions: 52, lines: 69 } as const;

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
    const thresholds = viteConfig.test?.coverage?.thresholds as Record<string, unknown> | undefined;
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
