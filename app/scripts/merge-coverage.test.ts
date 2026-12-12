import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "../src/server/testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const script = fileURLToPath(new URL("./merge-coverage.mjs", import.meta.url));
const dir = () => mkdtempSync(join(tmpdir(), "merge-coverage-"));

// Istanbul file entry; only the maps and counters merge-coverage.mjs reads matter here.
const entry = (counts: { s: Record<string, number>; f: Record<string, number>; b: Record<string, number[]> }, statementMap = { "0": { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } }) => ({
  path: "/repo/a.ts",
  statementMap,
  branchMap: { "0": { type: "if", line: 2, locations: [] } },
  fnMap: { "0": { name: "f", line: 1, loc: { start: { line: 1, column: 0 }, end: { line: 1, column: 9 } } } },
  ...counts,
});

const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });

describe("merge-coverage.mjs", () => {
  it("sums the counters of two shard inputs and keeps files only one shard ran", () => {
    const d = dir();
    const shard1 = join(d, "1.json");
    const shard2 = join(d, "2.json");
    const out = join(d, "merged.json");
    writeFileSync(shard1, JSON.stringify({
      "/repo/a.ts": entry({ s: { "0": 1, "1": 0 }, f: { "0": 2 }, b: { "0": [1, 0] } }),
      "/repo/only-1.ts": entry({ s: { "0": 1 }, f: { "0": 1 }, b: {} }),
    }));
    writeFileSync(shard2, JSON.stringify({
      "/repo/a.ts": entry({ s: { "0": 2, "1": 3 }, f: { "0": 1 }, b: { "0": [0, 2] } }),
    }));

    const result = run(out, shard1, shard2);
    expect(result.status).toBe(0);
    const merged = JSON.parse(readFileSync(out, "utf8"));
    expect(Object.keys(merged).sort()).toEqual(["/repo/a.ts", "/repo/only-1.ts"]);
    expect(merged["/repo/a.ts"].s).toEqual({ "0": 3, "1": 3 });
    expect(merged["/repo/a.ts"].f).toEqual({ "0": 3 });
    expect(merged["/repo/a.ts"].b).toEqual({ "0": [1, 2] });
  });

  it("fails when the same file has different maps across shards", () => {
    const d = dir();
    const shard1 = join(d, "1.json");
    const shard2 = join(d, "2.json");
    writeFileSync(shard1, JSON.stringify({ "/repo/a.ts": entry({ s: { "0": 1 }, f: {}, b: {} }) }));
    writeFileSync(shard2, JSON.stringify({
      "/repo/a.ts": entry({ s: { "0": 1 }, f: {}, b: {} }, { "0": { start: { line: 2, column: 0 }, end: { line: 2, column: 9 } } }),
    }));

    const result = run(join(d, "merged.json"), shard1, shard2);
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/map mismatch for \/repo\/a\.ts/);
  });

  it("refuses fewer than two inputs", () => {
    const d = dir();
    const shard1 = join(d, "1.json");
    writeFileSync(shard1, "{}");
    expect(run(join(d, "merged.json"), shard1).status).toBe(2);
    expect(run(join(d, "merged.json")).status).toBe(2);
  });
});
