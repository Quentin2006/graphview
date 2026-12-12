#!/usr/bin/env node
// Merge istanbul coverage-final.json files from Vitest shards (stdlib only).
// usage: merge-coverage.mjs OUTPUT INPUT...  (needs >= 2 inputs, fail-closed)
import { readFileSync, writeFileSync } from 'node:fs';
const [out, ...inputs] = process.argv.slice(2);
if (!out || inputs.length < 2) { console.error('usage: merge-coverage.mjs OUTPUT INPUT... (>=2 inputs)'); process.exit(2); }
const merged = {};
for (const path of inputs) {
  const cov = JSON.parse(readFileSync(path, 'utf8'));
  for (const [file, data] of Object.entries(cov)) {
    const cur = merged[file];
    if (!cur) { merged[file] = data; continue; }
    for (const k of ['statementMap', 'branchMap', 'fnMap']) {
      if (JSON.stringify(cur[k]) !== JSON.stringify(data[k])) { console.error(`map mismatch for ${file} in ${path}`); process.exit(1); }
    }
    for (const k of ['s', 'f']) for (const id in data[k]) cur[k][id] = (cur[k][id] ?? 0) + data[k][id];
    for (const id in data.b) cur.b[id] = data.b[id].map((n, i) => (cur.b[id]?.[i] ?? 0) + n);
  }
}
writeFileSync(out, JSON.stringify(merged) + '\n');
console.log(`merged ${inputs.length} coverage files -> ${out}`);
