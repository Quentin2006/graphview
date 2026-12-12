// Failure edges and settled collector nodes: schema rules, routing and prompt outcomes.
import { describe, expect, it } from "vitest";
import { flattenGraph, validateGraph, validatePart } from "../../shared/validate.ts";
import type { ValidationResult } from "../../shared/validate.ts";
import { diffGraph, diffSummaryLines } from "../../shared/graphdiff.ts";
import { failedLaneDir, nodeFirstMessage } from "./run.ts";
import { edgeStates, parentReady, reopenConsumed, routingPass } from "./condition.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";

const node = (id: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: "do it", input: { files: [] }, output: { files: [`${id}.txt`], summary: true }, ...extra,
});
const graph = (nodes: GraphNode[], edges: Graph["edges"]): Graph => ({ name: "failure-edges", goal: "handle failure", version: 1, nodes, edges });
const errorsOf = (r: ValidationResult): string[] => (r.ok ? [] : r.errors);

describe("failure edges and collectors in the schema", () => {
  it("accepts a failure edge and a settled collector", () => {
    const r = validateGraph(graph(
      [node("a"), node("b"), node("collect", { when: "settled" })],
      [
        { from: "a", to: "b", label: "failed", on: "failure" },
        { from: "a", to: "collect", label: "outcome", on: "failure" },
        { from: "b", to: "collect", label: "done" },
      ],
    ));
    expect(r.ok).toBe(true);
  });

  it("rejects a failure edge with a route or a fork", () => {
    const routed = validateGraph(graph(
      [node("a"), node("b")],
      [{ from: "a", to: "b", label: "", on: "failure", route: "boom" }],
    ));
    expect(routed.ok).toBe(false);
    expect(errorsOf(routed).join("\n")).toContain("failure edge cannot carry a route");

    const forked = validateGraph(graph(
      [node("a"), node("b")],
      [{ from: "a", to: "b", label: "", on: "failure", fork: true }],
    ));
    expect(forked.ok).toBe(false);
    expect(errorsOf(forked).join("\n")).toContain("failure edge cannot be a fork edge");
  });

  it("rejects an unknown edge outcome", () => {
    const r = validateGraph(graph([node("a"), node("b")], [{ from: "a", to: "b", label: "", on: "error" as never }]));
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join("\n")).toContain('on must be "failure"');
  });

  it("rejects a collector without parents or on a non-agent kind", () => {
    const lone = validateGraph(graph([node("a", { when: "settled" })], []));
    expect(lone.ok).toBe(false);
    expect(errorsOf(lone).join("\n")).toContain("settled collector needs at least one incoming edge");

    const join = validateGraph(graph(
      [node("a"), node("j", { kind: "join", join: { mode: "merge-all" }, when: "settled" })],
      [{ from: "a", to: "j", label: "" }],
    ));
    expect(join.ok).toBe(false);
    expect(errorsOf(join).join("\n")).toContain("when is only allowed on agent nodes");
  });

  it("keeps old graphs without the new fields valid", () => {
    expect(validateGraph(graph([node("a"), node("b")], [{ from: "a", to: "b", label: "a" }])).ok).toBe(true);
  });

  it("rejects a failure edge leaving a subgraph node", () => {
    const child = graph([node("a"), node("b")], [{ from: "a", to: "b", label: "" }]);
    const parent: Graph = {
      name: "parent", goal: "sub", version: 1,
      nodes: [
        { ...node("sub"), kind: "subgraph", output: { files: ["b.txt"], summary: true }, subgraph: { graph: child, exits: [{ node: "b" }] } },
        node("h"),
      ],
      edges: [{ from: "sub", to: "h", label: "", on: "failure" }],
    };
    const r = validateGraph(parent);
    expect(r.ok).toBe(false);
    expect(errorsOf(r).join("\n")).toContain("failure edge may not leave a subgraph node");
  });

  it("reports an edge whose outcome changed", () => {
    const before = graph([node("a"), node("b")], [{ from: "a", to: "b", label: "" }]);
    const after = graph([node("a"), node("b")], [{ from: "a", to: "b", label: "", on: "failure" }]);
    const d = diffGraph(before, after);
    expect(d.edges).toMatchObject([{ status: "changed" }]);
    expect(diffSummaryLines(d).join("\n")).toContain("(on failure)");
  });
});

describe("routing with failure edges", () => {
  it("takes failure edges, skips the success path, and still starts a collector", () => {
    const g = graph(
      [node("a"), node("b"), node("c"), node("collect", { when: "settled" })],
      [
        { from: "a", to: "b", label: "ok" },
        { from: "a", to: "c", label: "failed", on: "failure" },
        { from: "a", to: "collect", label: "outcome" },
      ],
    );
    const statuses = { a: "failed" as const, b: "waiting" as const, c: "waiting" as const, collect: "waiting" as const };
    expect(edgeStates(g, statuses, {})).toMatchObject([
      { edge: { to: "b" }, live: false },
      { edge: { to: "c" }, live: true },
      { edge: { to: "collect" }, live: false },
    ]);
    expect(routingPass(g, statuses, {}).skip).toEqual(["b"]);
  });

  it("does not skip a waiting node whose failure edge is live", () => {
    const g = graph([node("a"), node("b")], [{ from: "a", to: "b", label: "", on: "failure" }]);
    expect(routingPass(g, { a: "failed", b: "waiting" }, {}).skip).toEqual([]);
  });

  it("treats needs-user as a failure outcome: the failure edge is live and the collector is not skipped", () => {
    const g = graph(
      [node("a"), node("b"), node("collect", { when: "settled" })],
      [
        { from: "a", to: "b", label: "failed", on: "failure" },
        { from: "a", to: "collect", label: "outcome" },
      ],
    );
    const statuses = { a: "needs-user" as const, b: "waiting" as const, collect: "waiting" as const };
    expect(edgeStates(g, statuses, {})).toMatchObject([
      { edge: { to: "b" }, live: true },
      { edge: { to: "collect" }, live: false },
    ]);
    expect(routingPass(g, statuses, {}).skip).toEqual([]);
  });

  it("keeps a held parent pending: a release continues it, so neither failure edge nor collector fires", () => {
    const g = graph(
      [node("a"), node("b"), node("collect", { when: "settled" })],
      [
        { from: "a", to: "b", label: "failed", on: "failure" },
        { from: "a", to: "collect", label: "outcome" },
      ],
    );
    const statuses = { a: "held" as const, b: "waiting" as const, collect: "waiting" as const };
    expect(edgeStates(g, statuses, {})).toMatchObject([
      { edge: { to: "b" }, live: false },
      { edge: { to: "collect" }, live: false },
    ]);
    expect(routingPass(g, statuses, {}).skip).toEqual([]);
  });
});

describe("parentReady", () => {
  it("lets a failure edge feed a handler but keeps a plain converging node waiting", () => {
    expect(parentReady({ from: "a", to: "c", label: "" }, "failed", undefined, false)).toBe(false);
    expect(parentReady({ from: "a", to: "b", label: "", on: "failure" }, "failed", undefined, false)).toBe(true);
    expect(parentReady({ from: "a", to: "collect", label: "" }, "failed", undefined, true)).toBe(true);
    expect(parentReady({ from: "a", to: "c", label: "" }, "done", undefined, false)).toBe(true);
    expect(parentReady({ from: "a", to: "c", label: "" }, "running", undefined, false)).toBe(false);
  });
});

describe("reopenConsumed", () => {
  it("reopens the failure branch and the collectors that consumed the old outcome", () => {
    const g = graph(
      [node("a"), node("b"), node("c"), node("collect", { when: "settled" })],
      [
        { from: "a", to: "b", label: "", on: "failure" },
        { from: "a", to: "c", label: "" },
        { from: "b", to: "collect", label: "" },
      ],
    );
    expect(reopenConsumed(g, "a", { a: "failed", b: "done", c: "done", collect: "done" })).toEqual(["b", "collect"]);
  });

  it("leaves ordinary descendants alone", () => {
    const g = graph([node("a"), node("c")], [{ from: "a", to: "c", label: "" }]);
    expect(reopenConsumed(g, "a", { a: "done", c: "done" })).toEqual([]);
  });

  it("cascades from a reopened failure handler through plain descendants into their collector", () => {
    const g = graph(
      [node("a"), node("b"), node("c"), node("collect", { when: "settled" })],
      [
        { from: "a", to: "b", label: "", on: "failure" },
        { from: "b", to: "c", label: "" },
        { from: "c", to: "collect", label: "" },
      ],
    );
    expect(reopenConsumed(g, "a", { a: "failed", b: "done", c: "done", collect: "done" })).toEqual(["b", "c", "collect"]);
  });

  it("cascades from a reopened collector through its plain descendants", () => {
    const g = graph(
      [node("a"), node("collect", { when: "settled" }), node("c")],
      [
        { from: "a", to: "collect", label: "" },
        { from: "collect", to: "c", label: "" },
      ],
    );
    expect(reopenConsumed(g, "a", { a: "failed", collect: "done", c: "done" })).toEqual(["collect", "c"]);
  });
});

describe("failedLaneDir", () => {
  it("never publishes from the host checkout", () => {
    expect(failedLaneDir(undefined, "/repo")).toBeNull();
    expect(failedLaneDir("/repo", "/repo")).toBeNull();
    expect(failedLaneDir("/lanes/a", "/repo")).toBe("/lanes/a");
  });
});

describe("collector prompt", () => {
  it("lists each parent's outcome", () => {
    const g = graph([node("a"), node("b"), node("collect", { when: "settled" })], []);
    const msg = nodeFirstMessage(g, g.nodes[2]!, [], 1, undefined, [], [
      '- Node "a" (a): failed — boom',
      '- Node "b" (b): done',
    ]);
    expect(msg).toContain("# Parent outcomes");
    expect(msg).toContain('- Node "a" (a): failed — boom');
    expect(msg).toContain('- Node "b" (b): done');
  });
});

describe("subgraphs", () => {
  it("keeps failure edges and collector mode when flattening", () => {
    const child = graph(
      [node("a"), node("b", { when: "settled" })],
      [{ from: "a", to: "b", label: "", on: "failure" }],
    );
    const parent: Graph = {
      name: "parent", goal: "sub", version: 1,
      nodes: [{ ...node("sub"), kind: "subgraph", subgraph: { graph: child, exits: [{ node: "b" }] } }],
      edges: [],
    };
    const flat = flattenGraph(parent);
    expect(flat.graph.edges).toMatchObject([{ from: "sub--a", to: "sub--b", on: "failure" }]);
    expect(flat.graph.nodes.find((n) => n.id === "sub--b")?.when).toBe("settled");
  });
});

describe("part validation", () => {
  it("accepts a failure edge and a collector that mirror the graph rules", () => {
    const r = validatePart(
      [node("a"), node("b", { when: "settled" })],
      [{ from: "a", to: "b", label: "", on: "failure" }],
      ["a"], [{ node: "b" }],
    );
    expect(r.ok).toBe(true);
  });

  it("rejects a non-entry collector with no incoming edge", () => {
    const r = validatePart([node("a"), node("c", { when: "settled" })], [], ["a"], [{ node: "a" }]);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toContain("settled collector needs at least one incoming edge");
  });

  it("accepts an entry collector: it gets its parent when the part is spliced in", () => {
    const r = validatePart(
      [node("collect", { when: "settled" }), node("b")],
      [{ from: "collect", to: "b", label: "" }],
      ["collect"], [{ node: "b" }],
    );
    expect(r.ok).toBe(true);
  });

  it("rejects a failure edge carrying a route or a fork", () => {
    const routed = validatePart(
      [node("a"), node("b")],
      [{ from: "a", to: "b", label: "", on: "failure", route: "boom" }],
      ["a"], [{ node: "b" }],
    );
    expect(routed.errors.join("\n")).toContain("failure edge cannot carry a route");
    const forked = validatePart(
      [node("a"), node("b")],
      [{ from: "a", to: "b", label: "", on: "failure", fork: true }],
      ["a"], [{ node: "b" }],
    );
    expect(forked.errors.join("\n")).toContain("failure edge cannot be a fork edge");
  });
});
