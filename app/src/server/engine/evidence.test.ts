import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { outputEvidence } from "./evidence.ts";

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
