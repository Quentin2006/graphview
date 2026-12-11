import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

// Q-39: the latest-run section of the testing matrix must come from the current QA report,
// not from an older retest that was blocked before it could run anything.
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

// Q-41: docs/testing-matrix.md claimed POST /api/models/refresh was absent (404)
// and refreshModels() was only a local reload; both contradict the code + tests.
const doc = read("../../../docs/testing-matrix.md");

describe("testing-matrix model-refresh row vs the code", () => {
  it("does not claim the server endpoint is missing", () => {
    expect(doc).not.toContain("APP-MODELS-REFRESH-ENDPOINT-MISSING");
    expect(doc).not.toMatch(/models\/refresh[^.]*\b(absent|missing)\b/i);
    expect(doc).not.toContain("reports 404");
    expect(doc).not.toContain("missing server model-refresh endpoint");
    expect(doc).not.toContain("only a local cache reload");
  });

  it("documents the endpoint, its test, and the client POST-then-reload", () => {
    expect(doc).toContain("POST /api/models/refresh");
    expect(doc).toContain("model-refresh.test.ts");
    expect(doc).toContain("refreshModels()");
  });

  // Q-45: the matrix cited test-reports/baseline.md, combined.md and
  // backlog.json (absent from this tree) plus a 22-slot inventory in
  // FINAL.md that FINAL.md does not contain.
  it("cites only test-reports files that exist in this tree", () => {
    const cited = [...doc.matchAll(/test-reports\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]);
    expect(cited.length).toBeGreaterThan(0);
    for (const name of cited) {
      expect(existsSync(new URL(`../../../test-reports/${name}`, import.meta.url)), name).toBe(true);
    }
  });

  it("does not present totals from absent reports or a FINAL.md visual inventory", () => {
    expect(doc).not.toContain("baseline.md");
    expect(doc).not.toContain("combined.md");
    expect(doc).not.toContain("backlog.json");
    expect(doc).not.toContain("22 visual screen slots");
    expect(doc).not.toMatch(/\b864 passed\b|\b885\b|72\.23%/);
  });

  it("matches the sources it cites", () => {
    expect(read("./settings-api.ts")).toContain('api.post("/models/refresh"');
    expect(read("./model-refresh.test.ts")).toContain('"/api/models/refresh"');
    expect(read("../client/settingsApi.ts")).toContain('send("POST", "/api/models/refresh"');
  });
});
