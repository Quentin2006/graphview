import { describe, expect, it } from "vitest";
import { addNode, connect, duplicateNode, edgeKey, minimalNode, removeEdges, removeNodes, uniqueNodeId, updateEdge } from "./graphEdit.ts";
import type { Graph, GraphEdge, GraphNode } from "./types.ts";

const node = (id: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `prompt for ${id}`,
  input: { files: [] },
  output: { files: [`${id}.out`], summary: true },
  ...extra,
});
const edge = (from: string, to: string, extra: Partial<GraphEdge> = {}): GraphEdge => ({ from, to, label: `${from}->${to}`, ...extra });
const graph = (nodes: GraphNode[], edges: GraphEdge[] = []): Graph => ({ name: "t", goal: "goal", version: 1, nodes, edges });

describe("minimalNode", () => {
  it("builds validator-satisfying defaults for every kind", () => {
    const g = graph([]);
    for (const kind of ["agent", "milestone", "subgraph", "task"] as const) {
      const r = addNode(g, minimalNode(kind, `${kind}-1`));
      expect(r.errors).toEqual([]);
    }
    // a condition needs an incoming edge, a join needs parents (branches of a fork group)
    expect(addNode(g, minimalNode("condition", "c")).errors).toEqual([
      'node "c": a condition needs an incoming edge from an agent, another condition, a subgraph or a task',
    ]);
    expect(addNode(g, minimalNode("join", "j")).errors).toEqual(['node "j": a join must have parents (branches of a fork group)']);
    const withAgent = addNode(addNode(g, minimalNode("condition", "c")).graph, minimalNode("agent", "a"));
    expect(connect(withAgent.graph, { from: "a", to: "c", label: "done" }).errors).toEqual([]);
    expect(minimalNode("agent", "a").output.files).toEqual(["a.out"]);
    expect(minimalNode("condition", "c").condition?.routes).toHaveLength(2);
    expect(minimalNode("join", "j").join).toEqual({ mode: "merge-all" });
    expect(minimalNode("milestone", "m").output.files).toEqual([]);
    const sg = minimalNode("subgraph", "s");
    expect(sg.subgraph?.exits).toEqual([{ node: "step" }]);
    expect(sg.output.files).toEqual(sg.subgraph?.graph.nodes[0]?.output.files);
  });
});

describe("uniqueNodeId", () => {
  it("sanitizes to NODE_ID_RE and suffixes on collision", () => {
    const g = graph([node("a-copy"), node("a-copy-2")]);
    expect(uniqueNodeId(g, "A copy")).toBe("a-copy-3");
    expect(uniqueNodeId(g, "!!!")).toBe("node");
    expect(uniqueNodeId(g, "9 lives")).toBe("n9-lives");
  });
});

describe("addNode / removeNodes / removeEdges", () => {
  it("never mutates the input graph", () => {
    const g = graph([node("a")]);
    const r = addNode(g, node("b"));
    expect(g.nodes).toHaveLength(1);
    expect(r.graph.nodes).toHaveLength(2);
    expect(r.errors).toEqual([]);
  });

  it("removing a node takes its incident edges with it", () => {
    const g = graph([node("a"), node("b")], [edge("a", "b")]);
    const r = removeNodes(g, ["b"]);
    expect(r.graph.nodes.map((n) => n.id)).toEqual(["a"]);
    expect(r.graph.edges).toEqual([]);
  });

  it("removing an edge can orphan an input, and the errors say so", () => {
    const g = graph([node("a"), node("b", { input: { files: ["a.out"] } })], [edge("a", "b")]);
    expect(removeEdges(g, [edge("a", "b")]).errors).toEqual([
      'node "b": input "a.out" is not produced by any upstream node; remove it if it is an existing repo file (no declaration needed), or add an edge from a node that produces it',
    ]);
    expect(edgeKey(edge("a", "b"))).toBe("a→b");
  });
});

describe("connect / updateEdge re-validate", () => {
  it("a duplicate edge is reported by the validator", () => {
    const g = graph([node("a"), node("b")], [edge("a", "b")]);
    expect(connect(g, edge("a", "b")).errors).toContain("duplicate edge a → b");
  });

  it("an edge leaving a condition without its route is an error, and the route fixes it", () => {
    const c = minimalNode("condition", "c");
    const g = graph([node("a"), c, node("b")], [edge("a", "c")]);
    const bad = connect(g, edge("c", "b"));
    expect(bad.errors).toContain('edge c → b: an edge leaving condition "c" must have a route');
    expect(updateEdge(bad.graph, "c", "b", { route: "yes" }).errors).toEqual([]);
    expect(updateEdge(bad.graph, "c", "b", { route: "nope" }).errors[0]).toContain('route "nope" is not one of condition "c"\'s routes');
  });

  it("a lone fork edge is reported as an incomplete fork group", () => {
    const g = graph([node("a"), node("b")], [edge("a", "b")]);
    const r = updateEdge(g, "a", "b", { fork: true });
    expect(r.errors).toContain('fork group from node "a" needs at least 2 fork edges; it has 1');
    expect(updateEdge(r.graph, "a", "b", { fork: false }).errors).toEqual([]);
  });
});

describe("duplicateNode", () => {
  it("clones incoming and self edges, not outgoing ones, and gives an agent clone a scratch output", () => {
    const g = graph([node("up"), node("x"), node("down")], [edge("up", "x"), edge("x", "down")]);
    const r = duplicateNode(g, "x");
    expect(r.errors).toEqual([]);
    expect(r.id).toBe("x-copy");
    const copy = r.graph.nodes.find((n) => n.id === "x-copy")!;
    expect(copy.output.files).toEqual(["x-copy.out"]);
    expect(r.graph.edges.map(edgeKey)).toEqual(["up→x", "x→down", "up→x-copy"]);
    expect(g.edges).toHaveLength(2);
  });

  it("keeps no outputs on a cloned non-agent node", () => {
    const r = duplicateNode(graph([node("j", { kind: "join", join: { mode: "merge-all" }, output: { files: [], summary: true } })]), "j");
    expect(r.graph.nodes[1]!.output.files).toEqual([]);
    expect(r.graph.nodes[1]!.join).toEqual({ mode: "merge-all" });
  });

  it("clones a self edge onto the copy", () => {
    const r = duplicateNode(graph([node("x")], [edge("x", "x")]), "x");
    expect(r.graph.edges.map(edgeKey)).toEqual(["x→x", "x-copy→x-copy"]);
  });

  it("keeps a cloned subgraph's outputs covering its exits", () => {
    const g = addNode(graph([]), minimalNode("subgraph", "s")).graph;
    const r = duplicateNode(g, "s");
    expect(r.errors).toEqual([]);
    const copy = r.graph.nodes.find((n) => n.id === "s-copy")!;
    expect(copy.output.files).toEqual(["s-copy/step.out"]);
    const exits = new Set(copy.subgraph!.exits.map((x) => x.node));
    for (const o of copy.subgraph!.graph.nodes.filter((n) => exits.has(n.id)).flatMap((n) => n.output.files))
      expect(copy.output.files).toContain(o);
  });

  it("moves a cloned subgraph's exit outputs and the child inputs that read them", () => {
    const child = graph([node("a"), node("b", { input: { files: ["a.out"] } })], [edge("a", "b")]);
    const sg: GraphNode = {
      ...minimalNode("subgraph", "s"),
      subgraph: { graph: child, exits: [{ node: "a" }, { node: "b" }] },
      output: { files: ["a.out", "b.out"], summary: true },
    };
    const g = addNode(graph([]), sg).graph;
    const r = duplicateNode(g, "s");
    expect(r.errors).toEqual([]);
    const copied = r.graph.nodes.find((n) => n.id === "s-copy")!.subgraph!;
    expect(copied.graph.nodes.find((n) => n.id === "a")!.output.files).toEqual(["s-copy/a.out"]);
    expect(copied.graph.nodes.find((n) => n.id === "b")!.input.files).toEqual(["s-copy/a.out"]);
    expect(copied.graph.nodes.find((n) => n.id === "b")!.output.files).toEqual(["s-copy/b.out"]);
  });

  it("reports an unknown node without changing the graph", () => {
    const g = graph([node("a")]);
    const r = duplicateNode(g, "zzz");
    expect(r.graph).toBe(g);
    expect(r.errors).toEqual(['node "zzz" is not in the graph']);
  });
});
