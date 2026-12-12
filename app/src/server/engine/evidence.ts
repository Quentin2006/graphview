import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { NodeEvidence } from "../../shared/runstate.ts";

// A file is only a CANDIDATE report by name; its content decides whether it is one.
const REPORT = /(?:junit|test-results?|test-|vitest).*\.(?:xml|json)$/i;
// Caps keep a huge output, report or check list from exhausting memory or bloating the run doc.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 5 * 1024 * 1024;
export const MAX_OUTPUTS = 100;
export const MAX_CHECKS = 20;

async function hashFile(path: string, cap: number): Promise<string> {
  const info = await stat(path);
  if (!info.isFile() || info.size > cap) throw new Error(`file exceeds ${cap} bytes`);
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

async function readCapped(path: string, cap: number): Promise<string> {
  const handle = await open(path, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > cap) throw new Error(`file exceeds ${cap} bytes`);
    return (await handle.readFile()).toString("utf8");
  } finally { await handle.close(); }
}

const attr = (attrs: string, name: string): number => Number(attrs.match(new RegExp(`\\b${name}="(\\d+)"`))?.[1] ?? 0);

/** JUnit suites nest, and a parent repeats its children's totals, so only leaf suites are counted. */
function junitCounts(body: string): { tests: number; failed: number } {
  // Standard JUnit repeats totals on the root element; prefer them over summing nested suites.
  const root = body.match(/<\s*(?:[\w.-]+:)?(?:testsuite|testsuites)\b([^>]*)>/i);
  if (root && /\btests="/.test(root[1])) return { tests: attr(root[1], "tests"), failed: attr(root[1], "failures") + attr(root[1], "errors") };
  const stack: Array<{ attrs: string; children: number }> = [];
  let tests = 0, failed = 0;
  const leaf = (suite: { attrs: string; children: number }) => {
    if (suite.children) return;
    tests += attr(suite.attrs, "tests");
    failed += attr(suite.attrs, "failures") + attr(suite.attrs, "errors");
  };
  for (const m of body.matchAll(/<(\/)?(?:[\w.-]+:)?testsuite\b([^>]*)>/gi)) {
    if (m[1]) {
      const suite = stack.pop();
      if (suite) leaf(suite);
      if (stack.length) stack[stack.length - 1].children++;
    } else if (/\/\s*$/.test(m[2])) {
      leaf({ attrs: m[2], children: 0 });
      if (stack.length) stack[stack.length - 1].children++;
    } else {
      stack.push({ attrs: m[2], children: 0 });
    }
  }
  return { tests, failed };
}

type ReportSummary = NodeEvidence["reports"][number];

/**
 * Summarize a report only when its content declares one (a JUnit root element or Vitest fields).
 * Returns null for ordinary outputs that merely matched the file name. Throws when the content
 * clearly claims to be a report but is malformed, so a broken report stays fail-closed.
 */
function summarizeReport(path: string, body: string): ReportSummary | null {
  if (/\.xml$/i.test(path)) {
    const tag = body.match(/<\s*(?:[\w.-]+:)?([A-Za-z_][\w.-]*)/)?.[1];
    if (tag !== "testsuite" && tag !== "testsuites") return null;
    if (!new RegExp(`<\\/(?:[\\w.-]+:)?${tag}\\s*>`, "i").test(body)) throw new Error("invalid JUnit XML");
    const { tests, failed } = junitCounts(body);
    return { path, kind: "junit", tests, passed: Math.max(0, tests - failed), failed };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(body); } catch {
    if (/\bnum(?:Total|Passed|Failed)Tests\b/.test(body)) throw new Error("invalid Vitest JSON");
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const json = parsed as Record<string, unknown>;
  if (!("numTotalTests" in json) && !("numPassedTests" in json) && !("numFailedTests" in json)) return null;
  if (typeof json.numTotalTests !== "number" || typeof json.numPassedTests !== "number" || typeof json.numFailedTests !== "number") throw new Error("invalid Vitest JSON");
  return { path, kind: "vitest", tests: json.numTotalTests, passed: json.numPassedTests, failed: json.numFailedTests };
}

export async function outputEvidence(dir: string, files: string[]): Promise<Pick<NodeEvidence, "outputs" | "reports" | "verified" | "notes">> {
  const outputs: NodeEvidence["outputs"] = [];
  const reports: NodeEvidence["reports"] = [];
  const notes: string[] = [];
  let verified = files.length <= MAX_OUTPUTS;
  for (const path of files.slice(0, MAX_OUTPUTS)) {
    try {
      const full = resolve(dir, path);
      outputs.push({ path, sha256: await hashFile(full, MAX_OUTPUT_BYTES) });
      if (!REPORT.test(path)) continue;
      const info = await stat(full);
      if (info.size > MAX_REPORT_BYTES) {
        notes.push(`${path}: report skipped (${info.size} bytes > ${MAX_REPORT_BYTES})`);
        continue;
      }
      const summary = summarizeReport(path, await readCapped(full, MAX_REPORT_BYTES));
      if (summary) reports.push(summary);
    } catch { verified = false; }
  }
  if (outputs.length !== files.length) verified = false;
  return { outputs, reports, verified, ...(notes.length ? { notes } : {}) };
}

export function outputTail(text: string, max = 2000): string {
  return text.length > max ? text.slice(-max) : text;
}
