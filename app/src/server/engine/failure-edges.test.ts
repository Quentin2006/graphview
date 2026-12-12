// Failure edges and settled collector nodes: schema rules, routing and prompt outcomes.
import { describe, expect, it } from "vitest";
import { flattenGraph, validateGraph } from "../../shared/validate.ts";
import type { ValidationResult } from "../../shared/validate.ts";
import { diffGraph, diffSummaryLines } from "../../shared/graphdiff.ts";
import { nodeFirstMessage } from "./run.ts";
import { edgeStates, routingPass } from "./condition.ts";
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
