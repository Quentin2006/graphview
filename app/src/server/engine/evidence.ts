import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { NodeEvidence } from "../../shared/runstate.ts";

const REPORT = /(?:junit|test-results?|test-|vitest).*\.(?:xml|json)$/i;

export async function outputEvidence(dir: string, files: string[]): Promise<Pick<NodeEvidence, "outputs" | "reports" | "verified">> {
  const outputs: NodeEvidence["outputs"] = [];
  const reports: NodeEvidence["reports"] = [];
  let verified = true;
  for (const path of files) {
    try {
      const bytes = await readFile(resolve(dir, path));
      outputs.push({ path, sha256: createHash("sha256").update(bytes).digest("hex") });
      if (!REPORT.test(path)) continue;
      const body = bytes.toString("utf8");
      if (/\.xml$/i.test(path)) {
        const root = body.match(/<(?:[\w.-]+:)?(testsuite|testsuites)\b[^>]*>/i)?.[1];
        if (!root || !new RegExp(`<\\/(?:[\\w.-]+:)?${root}\\s*>`, "i").test(body)) throw new Error("invalid JUnit XML");
        const tests = [...body.matchAll(/\btests="(\d+)"/g)].reduce((n, m) => n + Number(m[1]), 0);
        const failed = [...body.matchAll(/\b(?:failures|errors)="(\d+)"/g)].reduce((n, m) => n + Number(m[1]), 0);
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
