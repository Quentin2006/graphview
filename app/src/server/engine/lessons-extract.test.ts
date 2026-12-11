import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { ArchitectAction } from "../../shared/runstate.ts";
import { extractLessons, type LessonRunInput } from "./lessons-extract.ts";

const node = (id: string, kind: GraphNode["kind"] = "agent"): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: [] }, output: { files: [], summary: true }, ...(kind ? { kind } : {}),
});

const graph: Graph = { name: "demo", goal: "g", version: 1, nodes: [node("a"), node("b"), node("c"), node("d")], edges: [] };

const run = (over: Partial<LessonRunInput> = {}): LessonRunInput => ({ status: "done", nodes: {}, ...over });

const action = (tool: string, time = "2026-01-01T00:00:00.000Z"): ArchitectAction => ({
  id: `act-${tool}`, time, tool, title: tool, reasoning: "because", details: "",
});

describe("extractLessons: failed nodes", () => {
  it("uses the unresolved raise reason as the kind", () => {
    const drafts = extractLessons(graph, run({
      nodes: { a: { status: "needs-user", failure: "check failed", finishedAt: "2026-01-01T00:00:00.000Z" } },
      inbox: [{ kind: "raise", node: "a", reason: "check-failed" }],
    }));
    expect(drafts.map((d) => d.kind)).toEqual(["check-failed"]);
    expect(drafts[0]!.evidence).toMatchObject({ graph: "demo", node: "a", nodeKind: "agent" });
  });

  it("falls back to node-failed without a raise", () => {
    const drafts = extractLessons(graph, run({ nodes: { a: { status: "failed", failure: "boom" } } }));
    expect(drafts.map((d) => d.kind)).toEqual(["node-failed"]);
  });

  it("skips auth, transient and fatal model failures", () => {
    for (const lastModelError of ["401 unauthorized", "rate limit exceeded", "context window exceeded"]) {
      const drafts = extractLessons(graph, run({
        nodes: { a: { status: "failed", failure: "boom", lastModelError } },
      }));
      expect(drafts, lastModelError).toEqual([]);
    }
  });

  it("skips an auth failure written only in the failure text", () => {
    expect(extractLessons(graph, run({ nodes: { a: { status: "failed", failure: "invalid api key" } } }))).toEqual([]);
  });

  it("treats a held node as terminal failed", () => {
    const drafts = extractLessons(graph, run({ nodes: { a: { status: "held", failure: "merge conflict" } } }), [], "2026-01-01T00:00:00.000Z");
    expect(drafts.map((d) => d.kind)).toEqual(["node-failed"]);
    expect(drafts[0]!.evidence.at).toBe("2026-01-01T00:00:00.000Z");
  });

  it("takes the clock as a parameter, so the same run extracts the same evidence", () => {
    const r = run({ nodes: { a: { status: "failed", failure: "boom" } } });
    expect(extractLessons(graph, r, [], "2026-01-01T00:00:00.000Z")).toEqual(
      extractLessons(graph, r, [], "2026-01-01T00:00:00.000Z"),
    );
  });

  it("ignores skipped, running and waiting nodes", () => {
    expect(extractLessons(graph, run({
      nodes: {
        a: { status: "skipped" }, b: { status: "running" }, c: { status: "waiting" },
      },
    }))).toEqual([]);
  });
});

describe("extractLessons: recovered nodes", () => {
  it("emits retry-succeeded after more than one attempt", () => {
    const drafts = extractLessons(graph, run({ nodes: { a: { status: "done", attempt: 2 } } }));
    expect(drafts.map((d) => d.kind)).toEqual(["retry-succeeded"]);
    expect(drafts[0]!.evidence.attempts).toBe(2);
  });

  it("emits retry-succeeded after a failed check", () => {
    const drafts = extractLessons(graph, run({ nodes: { a: { status: "done", attempt: 1, checkFailures: 1 } } }));
    expect(drafts.map((d) => d.kind)).toEqual(["retry-succeeded"]);
  });

  it("stays quiet for a clean first-attempt done node", () => {
    expect(extractLessons(graph, run({ nodes: { a: { status: "done", attempt: 1, checkFailures: 0 } } }))).toEqual([]);
  });
});

describe("extractLessons: graph pattern", () => {
  const failed = (id: string) => ({ status: "failed" as const, failure: "check failed" });
  const inbox = (id: string) => ({ kind: "raise", node: id, reason: "check-failed" });

  it("adds one graph-scoped lesson for ≥3 nodes of the same failure class at terminal", () => {
    const drafts = extractLessons(graph, run({
      status: "attention",
      nodes: { a: failed("a"), b: failed("b"), c: failed("c") },
      inbox: [inbox("a"), inbox("b"), inbox("c")],
    }));
    const pattern = drafts.filter((d) => d.signature.startsWith("graph-pattern|"));
    expect(pattern).toHaveLength(1);
    expect(pattern[0]!.kind).toBe("check-failed");
  });

  it("does not add a pattern before the graph is terminal", () => {
    const drafts = extractLessons(graph, run({
      status: "running", nodes: { a: failed("a"), b: failed("b"), c: failed("c") },
    }));
    expect(drafts.filter((d) => d.signature.startsWith("graph-pattern|"))).toEqual([]);
  });
});

describe("extractLessons: interventions and budget", () => {
  it("emits one intervention lesson per tool", () => {
    const drafts = extractLessons(graph, run(), [action("pause_run"), action("pause_run"), action("edit_graph")]);
    expect(drafts.map((d) => d.signature)).toEqual(["architect-intervention|pause_run", "architect-intervention|edit_graph"]);
  });

  it("emits token-budget on a stop or a latched stop", () => {
    expect(extractLessons(graph, run({ budget: "stop" })).map((d) => d.kind)).toEqual(["token-budget"]);
    expect(extractLessons(graph, run({ tokenStopLatched: true })).map((d) => d.kind)).toEqual(["token-budget"]);
    expect(extractLessons(graph, run({ budget: "warn" }))).toEqual([]);
  });
});

describe("extractLessons: evidence snippet", () => {
  it("redacts secrets and strips home paths", () => {
    const drafts = extractLessons(graph, run({
      nodes: { a: { status: "failed", failure: "cannot read /home/alice/work/out.txt (password=hunter2)" } },
    }));
    const snippet = drafts[0]!.evidence.snippet!;
    expect(snippet).toContain("~/work/out.txt");
    expect(snippet).not.toContain("/home/alice");
    expect(snippet).not.toContain("hunter2");
  });

  it("strips macOS and Windows home paths", () => {
    const drafts = extractLessons(graph, run({
      nodes: { a: { status: "failed", failure: "cannot read /Users/alice/work/out.txt or C:\\Users\\alice\\work\\out.txt" } },
    }));
    const snippet = drafts[0]!.evidence.snippet!;
    expect(snippet).not.toContain("alice");
    expect(snippet).toContain("~/work/out.txt");
    expect(snippet).toContain("~\\work\\out.txt");
  });

  it("keeps the templated fact when there is no failure text", () => {
    const drafts = extractLessons(graph, run({ nodes: { a: { status: "failed" } } }));
    expect(drafts[0]!.evidence.snippet).toBeUndefined();
    expect(drafts[0]!.body).toBeTruthy();
  });
});
