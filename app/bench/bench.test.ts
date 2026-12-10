import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { loadCases, repoGraphExists, validateBenchCase, type BenchCase } from "./cases.ts";
import { renderScoreboard, scoreCase, type Observed } from "./score.ts";
import type { Graph } from "../src/shared/types.ts";

const execFileP = promisify(execFile);
const graph: Graph = {
  name: "g", goal: "Build it", version: 1,
  nodes: [{ id: "a", title: "A", prompt: "do a", input: { files: [] }, output: { files: ["a.md"], summary: true } }],
  edges: [],
};
const baseCase: BenchCase = {
  id: "ok-case", title: "OK", graph: { kind: "inline", graph },
  checks: { runStatus: ["done"], nodes: { a: "done" }, files: ["a.md"], command: "test -s a.md" },
};
const observed = (patch: Partial<Observed>): Observed => ({
  runStatus: "done", nodes: { a: "done" }, files: ["a.md"], tokens: 42, commandExit: 0, ...patch,
});

describe("case loading", () => {
  it("loads at least 30 valid cases with unique ids", () => {
    const loaded = loadCases();
    expect(loaded.length).toBeGreaterThanOrEqual(30);
    expect(loaded.flatMap((e) => e.errors)).toEqual([]);
    expect(new Set(loaded.map((e) => e.case.id)).size).toBe(loaded.length);
    expect(loaded.some((e) => e.case.id === "smoke-linear" && e.case.faux)).toBe(true);
  });

  it("every repo case references an existing .graph directory", () => {
    for (const { case: c } of loadCases()) {
      if (c.graph.kind === "repo") expect(repoGraphExists(c.graph.name), c.id).toBe(true);
    }
  });
});

describe("validateBenchCase", () => {
  it("accepts a well-formed case", () => {
    expect(validateBenchCase(baseCase, graph)).toEqual([]);
  });

  it("rejects a bad id, unknown checked node, and missing goal", () => {
    expect(validateBenchCase({ ...baseCase, id: "Bad Id" }, graph)).toContainEqual(expect.stringContaining("must match"));
    expect(validateBenchCase({ ...baseCase, checks: { nodes: { nope: "done" } } }, graph))
      .toContainEqual(expect.stringContaining('unknown node "nope"'));
    expect(validateBenchCase({ ...baseCase, goal: "" }, { ...graph, goal: "" })).toContainEqual(expect.stringContaining("goal is required"));
  });

  it("rejects an invalid graph", () => {
    const bad: Graph = { ...graph, nodes: [graph.nodes[0]!, graph.nodes[0]!] };
    expect(validateBenchCase(baseCase, bad).join(" ")).toContain("graph is invalid");
  });
});

describe("scoreCase", () => {
  it("passes when every check matches", () => {
    const result = scoreCase(baseCase, observed({}));
    expect(result.status).toBe("pass");
    expect(result.reasons).toEqual([]);
    expect(result.tokens).toBe(42);
  });

  it("fails on run status, node status, missing file, and command exit", () => {
    expect(scoreCase(baseCase, observed({ runStatus: "attention" })).reasons.join(" ")).toContain('run status "attention"');
    expect(scoreCase(baseCase, observed({ nodes: { a: "failed" } })).reasons.join(" ")).toContain('node "a" is failed');
    expect(scoreCase(baseCase, observed({ files: [] })).reasons.join(" ")).toContain("missing output file a.md");
    expect(scoreCase(baseCase, observed({ commandExit: 1 })).reasons.join(" ")).toContain("command check exited 1");
  });

  it("fails (does not silently pass) when the command check could not run", () => {
    const result = scoreCase(baseCase, observed({ commandExit: null, commandSkipped: true }));
    expect(result.status).toBe("fail");
    expect(result.reasons.join(" ")).toContain("command check was not run");
  });
});

describe("renderScoreboard", () => {
  it("renders a table row per case with fail reasons", () => {
    const md = renderScoreboard([
      { id: "a", title: "A", status: "pass", durationMs: 1500, tokens: 10, reasons: [] },
      { id: "b", title: "B", status: "fail", durationMs: 2000, tokens: null, reasons: ["bad | pipe"] },
    ], { startedAt: "2026-01-01T00:00:00.000Z", mode: "faux" });
    expect(md).toContain("| a | pass | 1.5s | 10 |  |");
    expect(md).toContain("bad \\| pipe");
    expect(md).toContain("1 passed, 1 failed");
  });
});

describe("faux smoke run (integration)", () => {
  it("runs smoke-linear end-to-end and writes a scoreboard", async () => {
    const out = await mkdtemp(join(tmpdir(), "graphview-bench-"));
    try {
      const appDir = join(import.meta.dirname, "..");
      await execFileP(process.execPath, ["bench/bench.ts", "--faux", "--case", "smoke-linear", "--out", out], { cwd: appDir, timeout: 180_000 });
      const scoreboard = await readFile(join(out, "SCOREBOARD.md"), "utf8");
      expect(scoreboard).toContain("smoke-linear | pass");
      const files = await import("node:fs").then((fs) => fs.readdirSync(join(out, "results")));
      expect(files).toHaveLength(1);
      const results = JSON.parse(await readFile(join(out, "results", files[0]!), "utf8")) as { cases: Array<{ id: string; status: string }> };
      expect(results.cases).toEqual([expect.objectContaining({ id: "smoke-linear", status: "pass" })]);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }, 240_000);
});
