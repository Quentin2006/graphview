import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The CI coverage job is the only place coverage is measured, so without thresholds a
// coverage regression (e.g. deleted tests) still passes. This guards that gate.
const config = readFileSync(new URL("../vite.config.ts", import.meta.url), "utf8");

describe("coverage gate", () => {
  it("enforces statement, branch, function and line thresholds", () => {
    const thresholds = config.match(/thresholds:\s*\{([^}]*)\}/)?.[1];
    expect(thresholds).toBeDefined();
    for (const metric of ["statements", "branches", "functions", "lines"]) {
      const value = Number(thresholds?.match(new RegExp(`${metric}:\\s*(\\d+(?:\\.\\d+)?)`))?.[1]);
      expect(value, metric).toBeGreaterThan(0);
      expect(value, metric).toBeLessThanOrEqual(100);
    }
  });
});
