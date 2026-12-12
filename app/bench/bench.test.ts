import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { fetchJson, parseArgs, withTimeout } from "./bench.ts";
import { startIsolatedServer } from "../e2e/support/server.ts";
import { loadCases, resolveGraph, selectCases, validateBenchCase, type BenchCase, type LoadedCase } from "./cases.ts";
import { renderScoreboard, scoreCase, type Observed } from "./score.ts";
import type { Graph } from "../src/shared/types.ts";
import { tmpDir } from "../src/server/testing/tmp.ts";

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

const fixturesDir = join(import.meta.dirname, "fixtures");

describe("case loading", () => {
  // Repo (.graph) cases are excluded here: tests must not depend on the author's
  // mutable live .graph state. Repo-graph resolution is covered by committed fixtures below.
  it("loads the deterministic + library cases validly with unique ids", () => {
    const loaded = loadCases({ includeRepo: false });
    expect(loaded.length).toBeGreaterThanOrEqual(12);
    expect(loaded.flatMap((e) => e.errors)).toEqual([]);
    expect(new Set(loaded.map((e) => e.case.id)).size).toBe(loaded.length);
    expect(loaded.some((e) => e.case.id === "smoke-linear" && e.case.faux)).toBe(true);
  });

  it("resolves a repo graph from a committed fixture copy", () => {
    const g = resolveGraph({ id: "fx", title: "FX", graph: { kind: "repo", name: "sample" }, checks: { runStatus: ["done"] } }, fixturesDir);
    expect(g.name).toBe("bench-fixture-sample");
    expect(g.nodes.map((n) => n.id)).toEqual(["a"]);
  });

  it("rejects a legacy repo graph fixture (command node) instead of returning it", () => {
    expect(() => resolveGraph({ id: "fx", title: "FX", graph: { kind: "repo", name: "legacy" }, checks: { runStatus: ["done"] } }, fixturesDir))
      .toThrow(/legacy.*command node "old"/);
  });
});

describe("selectCases", () => {
  const entry = (id: string, faux?: boolean): LoadedCase => ({
    case: { ...baseCase, id, ...(faux === undefined ? {} : { faux }) }, graph, errors: [],
  });
  const loaded = [entry("faux-one", true), entry("real-one")];

  it("refuses real cases via --case without --server/--model", () => {
    expect(() => selectCases(loaded, { wanted: ["real-one"] })).toThrow(/real-one.*--server/);
    expect(() => selectCases(loaded, {})).not.toThrow(); // no selection => faux only
    expect(selectCases(loaded, {})).toEqual([loaded[0]]);
  });

  it("--faux forces faux-only selection and rejects --faux with --server", () => {
    expect(selectCases(loaded, { faux: true }).map((e) => e.case.id)).toEqual(["faux-one"]);
    expect(selectCases(loaded, { faux: true, wanted: ["faux-one"] }).map((e) => e.case.id)).toEqual(["faux-one"]);
    expect(() => selectCases(loaded, { faux: true, wanted: ["real-one"] })).toThrow(/--faux runs faux cases only.*real-one/);
    expect(() => selectCases(loaded, { faux: true, server: "http://x" })).toThrow(/--faux cannot be combined with --server/);
    expect(() => selectCases(loaded, { faux: true, server: "http://x", wanted: ["faux-one"] })).toThrow(/cannot be combined/);
  });

  it("allows real cases with --server or --model, and rejects unknown ids", () => {
    expect(selectCases(loaded, { wanted: ["real-one"], server: "http://x" }).map((e) => e.case.id)).toEqual(["real-one"]);
    expect(selectCases(loaded, { wanted: ["real-one"], model: "p/m" }).map((e) => e.case.id)).toEqual(["real-one"]);
    expect(() => selectCases(loaded, { wanted: ["nope"], server: "http://x" })).toThrow(/unknown case/);
  });
});

describe("fetch timeouts", () => {
  it("fetchJson aborts a hanging request at the timeout", async () => {
    const hanging = createServer(() => { /* never respond */ });
    await new Promise<void>((r) => hanging.listen(0, "127.0.0.1", r));
    try {
      const { port } = hanging.address() as { port: number };
      await expect(fetchJson(`http://127.0.0.1:${port}`, "/api/projects", undefined, 150)).rejects.toThrow(/timed out after 150ms/);
    } finally {
      hanging.closeAllConnections();
      await new Promise<void>((r) => hanging.close(() => r()));
    }
  });

  it("withTimeout rejects a promise that never settles", async () => {
    await expect(withTimeout(new Promise(() => {}), 100, "thing")).rejects.toThrow("thing timed out after 100ms");
  });

  it("withTimeout aborts an abortable operation and waits for its cleanup to settle", async () => {
    let aborted = false;
    let cleaned = false;
    await expect(withTimeout((signal) => new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => {
        aborted = true;
        setTimeout(() => { cleaned = true; reject(new Error("aborted")); }, 20);
      }, { once: true });
    }), 100, "thing", 2_000)).rejects.toThrow("thing timed out after 100ms");
    expect(aborted).toBe(true);
    expect(cleaned).toBe(true);
  });

  it("aborting a slow isolated-server start kills it and leaves no temp root behind", async () => {
    const before = new Set((await readdir(tmpdir())).filter((n) => n.startsWith("graphview-e2e-")));
    await expect(withTimeout((signal) => startIsolatedServer({ signal }), 50, "starting isolated server"))
      .rejects.toThrow("starting isolated server timed out after 50ms");
    const after = (await readdir(tmpdir())).filter((n) => n.startsWith("graphview-e2e-") && !before.has(n));
    expect(after).toEqual([]);
  }, 60_000);

  it("CLI rejects --faux combined with --server instead of running every case", async () => {
    const appDir = join(import.meta.dirname, "..");
    const err = await execFileP(process.execPath, ["bench/bench.ts", "--faux", "--server", "http://127.0.0.1:9"], { cwd: appDir, timeout: 30_000 })
      .then(() => null, (e: unknown) => e as { stderr?: string; code?: number });
    expect(err).not.toBeNull();
    expect((err as { stderr?: string }).stderr ?? "").toContain("--faux cannot be combined with --server");
    expect(parseArgs(["--faux", "--server", "http://x"])).toMatchObject({ faux: true, server: "http://x" });
  }, 60_000);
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

  it("rejects empty checks (no check would be evaluated)", () => {
    for (const checks of [{}, { nodes: {} }, { files: [] }, { runStatus: [] }] as BenchCase["checks"][]) {
      expect(validateBenchCase({ ...baseCase, checks }, graph).join(" ")).toContain("at least one check");
    }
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

  it("fails when the case has no checks at all, even if everything observed looks fine", () => {
    const result = scoreCase({ ...baseCase, checks: {} }, observed({}));
    expect(result.status).toBe("fail");
    expect(result.reasons.join(" ")).toContain("no checks configured");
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
  it("runs two faux cases end-to-end (fresh isolated server per case) and writes a scoreboard", async () => {
    const out = tmpDir("graphview-bench-");
    try {
      const appDir = join(import.meta.dirname, "..");
      await execFileP(process.execPath, ["bench/bench.ts", "--faux", "--case", "smoke-linear,fork-join-two", "--out", out], { cwd: appDir, timeout: 240_000 });
      const scoreboard = await readFile(join(out, "SCOREBOARD.md"), "utf8");
      expect(scoreboard).toContain("smoke-linear | pass");
      expect(scoreboard).toContain("fork-join-two | pass");
      const files = await import("node:fs").then((fs) => fs.readdirSync(join(out, "results")));
      expect(files).toHaveLength(1);
      const results = JSON.parse(await readFile(join(out, "results", files[0]!), "utf8")) as { cases: Array<{ id: string; status: string }> };
      expect(results.cases).toEqual([
        expect.objectContaining({ id: "smoke-linear", status: "pass" }),
        expect.objectContaining({ id: "fork-join-two", status: "pass" }),
      ]);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }, 300_000);
});
