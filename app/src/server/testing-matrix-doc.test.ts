import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-39: the latest-run section of the testing matrix must come from the current QA report,
// not from an older retest that was blocked before it could run anything.
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");
const matrix = read("../../../docs/testing-matrix.md");
const report = JSON.parse(read("../../../test-reports/current.json")) as {
  verdict: "pass" | "fail";
  counts: Record<string, number>;
  failures: unknown[];
};
const intro = matrix.slice(0, matrix.indexOf("## Feature matrix"));
const latestRow = matrix.split("\n").find((line) => line.startsWith("| Latest fresh retest")) ?? "";

describe("testing-matrix latest-run section vs current.json", () => {
  it("declares the verdict of the latest run", () => {
    expect(intro).toContain(`**${report.verdict.toUpperCase()}**`);
    if (report.verdict === "pass") expect(intro).not.toMatch(/FAIL\/BLOCKED/);
  });

  it("quotes the suite counts of the latest run", () => {
    for (const suite of ["vitest", "playwright"]) {
      const count = (field: string) => report.counts[`${suite}.${field}`];
      if (count("total") === undefined) continue;
      expect(intro, suite).toContain(`${count("passed")} passed`);
      expect(intro, suite).toContain(String(count("total")));
      if (count("skipped")) expect(intro, suite).toContain(`${count("skipped")} skipped`);
      expect(latestRow, suite).toContain(String(count("passed")));
      expect(latestRow, suite).toContain(String(count("total")));
    }
  });
});
