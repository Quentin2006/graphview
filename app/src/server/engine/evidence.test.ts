import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { outputEvidence } from "./evidence.ts";
import { normalizeNodeRec } from "./run.ts";

let dir = "";
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); dir = ""; });

it("hashes declared files and parses JUnit and Vitest summaries", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await mkdir(join(dir, "reports"));
  await writeFile(join(dir, "out.txt"), "result");
  await writeFile(join(dir, "reports/junit.xml"), '<testsuite tests="2" failures="1" errors="0"></testsuite>');
  await writeFile(join(dir, "reports/vitest.json"), JSON.stringify({ numTotalTests: 4, numPassedTests: 3, numFailedTests: 1 }));
  const result = await outputEvidence(dir, ["out.txt", "reports/junit.xml", "reports/vitest.json"]);
  expect(result.verified).toBe(true);
  expect(result.outputs[0]?.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(result.reports).toEqual([
    { path: "reports/junit.xml", kind: "junit", tests: 2, passed: 1, failed: 1 },
    { path: "reports/vitest.json", kind: "vitest", tests: 4, passed: 3, failed: 1 },
  ]);
});

it("fails closed for missing outputs and unparseable reports", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "junit.xml"), "<testsuite tests=\"1\">");
  const result = await outputEvidence(dir, ["junit.xml", "missing.txt"]);
  expect(result.verified).toBe(false);
  expect(result.outputs).toHaveLength(1);
  expect(result.reports).toEqual([]);
});

it("counts nested JUnit suites once from their leaves", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "junit.xml"), [
    '<testsuites tests="5" failures="1">',
    '<testsuite tests="5" failures="1" errors="0">',
    '<testsuite tests="2" failures="1" errors="0"></testsuite>',
    '<testsuite tests="3" failures="0" errors="0"></testsuite>',
    "</testsuite>",
    "</testsuites>",
  ].join(""));
  const result = await outputEvidence(dir, ["junit.xml"]);
  expect(result.verified).toBe(true);
  expect(result.reports).toEqual([{ path: "junit.xml", kind: "junit", tests: 5, passed: 4, failed: 1 }]);
});

it("prefers root JUnit totals over the nested suites that repeat them", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "junit.xml"), [
    '<testsuites tests="3" failures="1">',
    '<testsuite tests="3" failures="1">',
    '<testsuite tests="1" failures="1"></testsuite>',
    '<testsuite tests="2" failures="0"></testsuite>',
    "</testsuite>",
    "</testsuites>",
  ].join(""));
  const result = await outputEvidence(dir, ["junit.xml"]);
  expect(result.reports).toEqual([{ path: "junit.xml", kind: "junit", tests: 3, passed: 2, failed: 1 }]);
});

it("sums suites when the JUnit root carries no totals", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "junit.xml"), [
    "<testsuites>",
    '<testsuite tests="2" failures="1"></testsuite>',
    '<testsuite tests="3" failures="0"></testsuite>',
    "</testsuites>",
  ].join(""));
  const result = await outputEvidence(dir, ["junit.xml"]);
  expect(result.verified).toBe(true);
  expect(result.reports).toEqual([{ path: "junit.xml", kind: "junit", tests: 5, passed: 4, failed: 1 }]);
});

it("does not treat ordinary outputs as reports just because of their name", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "test-helpers.json"), JSON.stringify({ helper: true }));
  await writeFile(join(dir, "test-data.xml"), "<coverage></coverage>");
  const result = await outputEvidence(dir, ["test-helpers.json", "test-data.xml"]);
  expect(result.verified).toBe(true);
  expect(result.reports).toEqual([]);
  expect(result.outputs).toHaveLength(2);
});

it("still fails closed for a file that declares itself a report but is malformed", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "vitest.json"), '{"numTotalTests": 3,');
  const result = await outputEvidence(dir, ["vitest.json"]);
  expect(result.verified).toBe(false);
  expect(result.reports).toEqual([]);
});

it("skips an oversized report with a note instead of failing the node", async () => {
  dir = await mkdtemp(join(tmpdir(), "gv-evidence-"));
  await writeFile(join(dir, "junit.xml"), Buffer.alloc(5 * 1024 * 1024 + 1, 32));
  const result = await outputEvidence(dir, ["junit.xml"]);
  expect(result.verified).toBe(true);
  expect(result.reports).toEqual([]);
  expect(result.outputs).toHaveLength(1);
  expect(result.notes?.[0]).toContain("junit.xml: report skipped");
});

it("keeps legacy evidence undefined and drops malformed evidence at the run-doc boundary", () => {
  const good = { checks: [], outputs: [{ path: "a.txt", sha256: "a".repeat(64) }], reports: [], verified: true };
  expect(normalizeNodeRec({ evidence: good }, "n").evidence).toEqual(good);
  // A pre-evidence run doc normalizes to null (the live view maps that to undefined), never an empty bundle.
  expect(normalizeNodeRec({}, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: null }, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: { ...good, outputs: [{ path: "a.txt", sha256: "nope" }] } }, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: { ...good, checks: [{ command: "x", exitCode: 0, durationMs: 1 }] } as never }, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: { ...good, checks: "nope" } as never }, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: { ...good, reports: [{ path: "r", kind: "other", tests: 1, passed: 1, failed: 0 }] } as never }, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: { ...good, notes: "nope" } as never }, "n").evidence).toBeNull();
  expect(normalizeNodeRec({ evidence: { ...good, notes: ["skipped"] } }, "n").evidence).toEqual({ ...good, notes: ["skipped"] });
});
