import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  checkEvalSuite,
  evalAttemptVerdict,
  evalCaseScore,
  evalSummary,
  evalThresholdMet,
  type EvalAttemptResult,
  type EvalCheckResult,
  type EvalSuite,
  type EvalVerdict,
} from "./evals.ts";
import { covers, validateGraph } from "./validate.ts";

const graph = () => ({
  name: "g",
  goal: "do it",
  version: 1,
  nodes: [{ id: "a", title: "A", prompt: "do", input: { files: [] }, output: { files: ["out.md"], summary: true } }],
  edges: [],
});

const suite = (patch: Record<string, unknown> = {}) => ({
  kind: "eval-suite",
  name: "s",
  title: "S",
  description: "d",
  version: 1,
  cases: [{ id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "status" }] }],
  ...patch,
});

describe("checkEvalSuite", () => {
  it("accepts a minimal suite", () => {
    expect(checkEvalSuite(suite())).toEqual([]);
  });

  it("rejects a non-object and envelope mistakes", () => {
    expect(checkEvalSuite(null)).toEqual(["eval suite must be an object"]);
    const errors = checkEvalSuite(suite({ kind: "nope", name: "Bad Name", version: 2, threshold: 1.5 }));
    expect(errors).toEqual(expect.arrayContaining([
      'kind must be "eval-suite"',
      expect.stringContaining("name must match"),
      "version must be 1",
      "threshold must be a number between 0 and 1",
    ]));
  });

  it("rejects unknown fields at every level", () => {
    expect(checkEvalSuite(suite({ extra: true }))).toContain('suite: unknown field "extra"');
    const badCase = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "status" }], nope: 1 }] }));
    expect(badCase).toContain('cases[0]: unknown field "nope"');
    const badCheck = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "status", nope: 1 }] }] }));
    expect(badCheck).toContain('cases[0].checks[0]: unknown field "nope"');
  });

  it("requires exactly one of goal or graph", () => {
    const neither = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", checks: [{ id: "k", kind: "status" }] }] }));
    expect(neither).toContain("cases[0]: exactly one of goal or graph is required");
    const both = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", goal: "g", graph: graph(), checks: [{ id: "k", kind: "status" }] }] }));
    expect(both).toContain("cases[0]: exactly one of goal or graph is required");
  });

  it("rejects duplicate case, variant and check ids", () => {
    const case0 = { id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "status" }] };
    expect(checkEvalSuite(suite({ cases: [case0, case0] }))).toContain('cases[1].id "c" is duplicated');
    expect(checkEvalSuite(suite({ variants: [{ id: "v", label: "V" }, { id: "v", label: "V2" }] }))).toContain('variants[1].id "v" is duplicated');
    const dupCheck = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "status" }, { id: "k", kind: "budget", maxTokens: 1 }] }] }));
    expect(dupCheck).toContain('cases[0].checks[1].id "k" is duplicated');
  });

  it("rejects host-isolation nodes with a reason", () => {
    const hostGraph = { ...graph(), nodes: [{ ...graph().nodes[0], isolation: "host" }] };
    const errors = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: hostGraph, checks: [{ id: "k", kind: "status" }] }] }));
    expect(errors).toContain('cases[0].graph: node "a" uses host isolation; eval cases must run in containers');
  });

  it("rejects node kinds the engine resolves to host", () => {
    const run = (g: unknown) =>
      checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: g, checks: [{ id: "k", kind: "status" }] }] }));
    const host = 'cases[0].graph: node "m" uses host isolation; eval cases must run in containers';
    const milestone = {
      ...graph(),
      nodes: [{ id: "m", title: "M", kind: "milestone", prompt: "ship", input: { files: [] }, output: { files: [], summary: true } }],
    };
    expect(run(milestone)).toContain(host);
    // A milestone check is still a host command, so it must be rejected too.
    const checked = { ...milestone, nodes: [{ ...milestone.nodes[0], output: { files: [], summary: true, check: "echo ok" } }] };
    expect(run(checked)).toContain(host);

    const condition = {
      ...graph(),
      nodes: [
        graph().nodes[0],
        { id: "gate", title: "Gate", kind: "condition", prompt: "", condition: { routes: [{ name: "ok", description: "fine" }, { name: "bad", description: "not fine" }] }, input: { files: [] }, output: { files: [], summary: true } },
        { id: "b", title: "B", prompt: "go", input: { files: [] }, output: { files: ["b.md"], summary: true } },
      ],
      edges: [{ from: "a", to: "gate", label: "x" }, { from: "gate", to: "b", label: "ok", route: "ok" }],
    };
    expect(run(condition)).toContain('cases[0].graph: node "gate" uses host isolation; eval cases must run in containers');
  });

  it("runs every embedded graph through validateGraph", () => {
    const broken = { ...graph(), edges: [{ from: "a", to: "missing", label: "x" }] };
    const errors = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: broken, checks: [{ id: "k", kind: "status" }] }] }));
    expect(errors).toContain('cases[0].graph: edge a → missing: unknown node "missing"');
  });

  it("sends every declared path through pathProblem", () => {
    const out = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "output", files: ["../escape"] }] }] }));
    expect(out).toContain('cases[0].checks[0].files "../escape" contains a ".." segment');
    const contains = checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: graph(), checks: [{ id: "k", kind: "contains", path: "/etc/passwd", text: "x" }] }] }));
    expect(contains).toContain('cases[0].checks[0].path "/etc/passwd" is an absolute path');
  });

  it("enforces the caps", () => {
    const manyCases = Array.from({ length: 51 }, (_, i) => ({ id: `c${i}`, title: "C", graph: graph(), checks: [{ id: "k", kind: "status" }] }));
    expect(checkEvalSuite(suite({ cases: manyCases }))).toContain("cases must have at most 50 entries");
    const manyVariants = Array.from({ length: 5 }, (_, i) => ({ id: `v${i}`, label: "V" }));
    expect(checkEvalSuite(suite({ variants: manyVariants }))).toContain("variants must have at most 4 entries");
    const manyChecks = Array.from({ length: 21 }, (_, i) => ({ id: `k${i}`, kind: "status" }));
    expect(checkEvalSuite(suite({ cases: [{ id: "c", title: "C", graph: graph(), checks: manyChecks }] }))).toContain("cases[0].checks must have at most 20 entries");
  });
});

const check = (ok: boolean | null): EvalCheckResult => ({ id: "k", ok, detail: "" });
const attempt = (verdict: EvalVerdict, score: number): EvalAttemptResult => ({
  runId: "run", suite: "s", suiteHash: "h", caseId: "c", variantId: "v", repeat: 1,
  graphName: "g", verdict, score, checks: [], durationMs: 1, models: {}, startedAt: "t", finishedAt: "t",
});

describe("eval scoring", () => {
  it("scores a case as passed checks over total checks", () => {
    expect(evalCaseScore([])).toBe(0);
    expect(evalCaseScore([check(true), check(false)])).toBe(0.5);
    expect(evalCaseScore([check(true), check(null)])).toBe(0.5);
    expect(evalCaseScore([check(true), check(true)])).toBe(1);
  });

  it("derives an attempt verdict", () => {
    expect(evalAttemptVerdict([check(true), check(true)])).toBe("pass");
    expect(evalAttemptVerdict([check(true), check(false)])).toBe("fail");
    expect(evalAttemptVerdict([check(true), check(null)])).toBe("inconclusive");
    expect(evalAttemptVerdict([])).toBe("inconclusive");
    expect(evalAttemptVerdict([check(true)], { interrupted: true })).toBe("interrupted");
    expect(evalAttemptVerdict([check(true)], { interrupted: true, cancelled: true })).toBe("cancelled");
  });

  it("summarises against the declared denominator", () => {
    expect(evalSummary([attempt("pass", 1), attempt("fail", 0.5)], 2, 0.75)).toEqual({
      passed: 1, total: 2, score: 0.75, threshold: 0.75, complete: true,
    });
    // A missing attempt is incomplete even when the recorded ones all scored.
    const missing = evalSummary([attempt("pass", 1)], 2, 0.75);
    expect(missing.complete).toBe(false);
    expect(evalThresholdMet(missing)).toBe(false);
    // Inconclusive is excluded from the mean but still a recorded attempt.
    const inconclusive = evalSummary([attempt("pass", 1), attempt("inconclusive", 0)], 2, 0.75);
    expect(inconclusive.score).toBe(1);
    expect(inconclusive.complete).toBe(true);
    // Interrupted never counts as complete.
    const interrupted = evalSummary([attempt("pass", 1), attempt("interrupted", 0)], 2, 0.75);
    expect(interrupted.complete).toBe(false);
    expect(evalThresholdMet(interrupted)).toBe(false);
    // Threshold decides the pass.
    expect(evalThresholdMet(evalSummary([attempt("fail", 0.5)], 1, 0.75))).toBe(false);
    expect(evalThresholdMet(evalSummary([], 0, 0))).toBe(false);
  });
});

const BUILTIN_PATH = fileURLToPath(new URL("../../evals/swarm-benchmark.json", import.meta.url));

describe("builtin swarm benchmark", () => {
  const builtin = JSON.parse(readFileSync(BUILTIN_PATH, "utf8")) as EvalSuite;

  it("is a valid suite", () => {
    expect(checkEvalSuite(builtin)).toEqual([]);
    expect(builtin.name).toBe("swarm-benchmark");
    expect(builtin.threshold).toBe(0.75);
    expect(builtin.cases).toHaveLength(5);
    expect(builtin.cases.filter((c) => c.graph)).toHaveLength(4);
    expect(builtin.cases.filter((c) => c.goal)).toHaveLength(1);
    expect(builtin.variants?.map((v) => v.id)).toEqual(["default", "alternate"]);
  });

  it("cannot rot: every graph validates and every check points at what the graph produces", () => {
    for (const c of builtin.cases) {
      expect(c.checks.some((k) => k.kind === "status"), c.id).toBe(true);
      expect(c.checks.some((k) => k.kind === "output"), c.id).toBe(true);
      expect(c.checks.some((k) => k.kind === "command"), c.id).toBe(true);
      const paths = c.checks.flatMap((k) => (k.kind === "output" ? k.files : k.kind === "contains" ? [k.path] : []));
      for (const p of paths) expect(p.startsWith("eval-out/"), `${c.id}: ${p}`).toBe(true);
      if (!c.graph) continue; // goal cases build their graph at run time
      expect(validateGraph(c.graph).ok, c.id).toBe(true);
      const produced = c.graph.nodes.flatMap((n) => n.output.files);
      for (const k of c.checks) {
        if (k.kind === "output") for (const f of k.files) expect(produced.some((o) => covers(o, f)), `${c.id}: ${f}`).toBe(true);
        if (k.kind === "contains") expect(produced.some((o) => covers(o, k.path)), `${c.id}: ${k.path}`).toBe(true);
      }
    }
  });
});
