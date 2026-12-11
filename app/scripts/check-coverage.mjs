#!/usr/bin/env node
// Enforce the coverage thresholds on a MERGED istanbul coverage-final.json (stdlib only).
// Per-shard Vitest runs skip thresholds; this is the gate that checks the shard totals.
// usage: check-coverage.mjs COVERAGE_FINAL_JSON
import { readFileSync } from "node:fs";
const file = process.argv[2];
if (!file) { console.error("usage: check-coverage.mjs COVERAGE_FINAL_JSON"); process.exit(2); }
const thresholds = JSON.parse(readFileSync(new URL("../coverage-thresholds.json", import.meta.url), "utf8"));
const cov = JSON.parse(readFileSync(file, "utf8"));
if (!Object.keys(cov).length) { console.error("no coverage entries in " + file); process.exit(1); }
// [covered, total] per metric, matching istanbul's summary math.
const totals = { statements: [0, 0], branches: [0, 0], functions: [0, 0], lines: [0, 0] };
for (const data of Object.values(cov)) {
  const lines = {};
  for (const [id, n] of Object.entries(data.s)) {
    totals.statements[1]++; if (n > 0) totals.statements[0]++;
    const line = data.statementMap[id].start.line;
    lines[line] = Math.max(lines[line] ?? 0, n);
  }
  for (const counts of Object.values(data.b)) for (const n of counts) { totals.branches[1]++; if (n > 0) totals.branches[0]++; }
  for (const n of Object.values(data.f)) { totals.functions[1]++; if (n > 0) totals.functions[0]++; }
  for (const n of Object.values(lines)) { totals.lines[1]++; if (n > 0) totals.lines[0]++; }
}
let failed = false;
for (const [metric, floor] of Object.entries(thresholds)) {
  const [covered, total] = totals[metric];
  const pct = total === 0 ? 100 : (covered / total) * 100;
  console.log(`${metric}: ${pct.toFixed(2)}% (threshold ${floor}%)`);
  if (pct < floor) failed = true;
}
if (failed) { console.error("merged coverage is below the configured thresholds"); process.exit(1); }
