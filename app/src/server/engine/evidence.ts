import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { NodeEvidence } from "../../shared/runstate.ts";

const REPORT = /(?:junit|test-results?|test-|vitest).*\.(?:xml|json)$/i;
// Caps keep a huge output, report or check list from exhausting memory or bloating the run doc.
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MAX_REPORT_BYTES = 8 * 1024 * 1024;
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

export async function outputEvidence(dir: string, files: string[]): Promise<Pick<NodeEvidence, "outputs" | "reports" | "verified">> {
  const outputs: NodeEvidence["outputs"] = [];
  const reports: NodeEvidence["reports"] = [];
  let verified = files.length <= MAX_OUTPUTS;
  for (const path of files.slice(0, MAX_OUTPUTS)) {
    try {
      const full = resolve(dir, path);
      outputs.push({ path, sha256: await hashFile(full, MAX_OUTPUT_BYTES) });
      if (!REPORT.test(path)) continue;
      const body = await readCapped(full, MAX_REPORT_BYTES);
      if (/\.xml$/i.test(path)) {
        const root = body.match(/<(?:[\w.-]+:)?(testsuite|testsuites)\b[^>]*>/i)?.[1];
        if (!root || !new RegExp(`<\\/(?:[\\w.-]+:)?${root}\\s*>`, "i").test(body)) throw new Error("invalid JUnit XML");
        const { tests, failed } = junitCounts(body);
        reports.push({ path, kind: "junit", tests, passed: Math.max(0, tests - failed), failed });
      } else {
        const json = JSON.parse(body) as { numTotalTests?: number; numPassedTests?: number; numFailedTests?: number; testResults?: unknown[] };
        if (typeof json.numTotalTests !== "number" || typeof json.numPassedTests !== "number" || typeof json.numFailedTests !== "number") throw new Error("invalid Vitest JSON");
        reports.push({ path, kind: "vitest", tests: json.numTotalTests, passed: json.numPassedTests, failed: json.numFailedTests });
      }
    } catch { verified = false; }
  }
  if (outputs.length !== files.length) verified = false;
  return { outputs, reports, verified };
}

export function outputTail(text: string, max = 2000): string {
  return text.length > max ? text.slice(-max) : text;
}
