import { describe, expect, it } from "vitest";
import { flattenGraph, validateGraph } from "./validate.ts";
import type { Graph, GraphEdge, GraphNode, SubgraphExit } from "./types.ts";

const node = (id: string, input: string[] = [], output: string[] = []): GraphNode => ({
  id, title: id, prompt: "p", input: { files: input }, output: { files: output, summary: true },
});
const ed = (from: string, to: string, over: Partial<GraphEdge> = {}): GraphEdge => ({ from, to, label: "x", ...over });
const graph = (nodes: GraphNode[], edges: GraphEdge[] = []): Graph => ({ name: "t", goal: "g", version: 1, nodes, edges });
const sg = (id: string, child: Graph, exits: Array<string | SubgraphExit>, over: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: "", input: { files: [] }, output: { files: [], summary: true },
  kind: "subgraph", subgraph: { graph: child, exits: exits.map((x) => (typeof x === "string" ? { node: x } : x)) }, ...over,
});
const cond = (id: string, routes: string[]): GraphNode => ({
  ...node(id), kind: "condition", prompt: "", output: { files: [], summary: true },
  condition: { routes: routes.map((name) => ({ name, description: "d" })) },
});
// "a" is the real entry: the only other edge into it is the loop's back edge.
const loopingChild = (): Graph => graph(
  [node("a", [], ["a.md"]), cond("c", ["again", "done"])],
  [ed("a", "c"), ed("c", "a", { route: "again" })],
);

describe("flattenGraph", () => {
  it("is the identity when there are no subgraphs", () => {
    const g = graph([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [ed("a", "b")]);
    const flat = flattenGraph(g);
    expect(flat.graph).toEqual(g);
    expect(flat.subgraphs).toEqual({});
  });

  it("does not cap a plain graph larger than the expansion limits", () => {
    const nodes = Array.from({ length: 200 }, (_, i) => node(`n${i}`));
    const edges = nodes.slice(1).map((n, i) => ed(nodes[i]!.id, n.id));
    const g = graph(nodes, edges);
    expect(flattenGraph(g)).toEqual({ graph: g, subgraphs: {}, problems: [] });
  });

  it("wires parent edges to every entry and every exit to each original target, keeping labels", () => {
    const child = graph(
      [node("e1", [], ["e1.md"]), node("e2", [], ["e2.md"]), node("x1", ["e1.md"], ["x1.md"]), node("x2", ["e2.md"], ["x2.md"])],
      [ed("e1", "x1"), ed("e2", "x2")],
    );
    const parent = graph(
      [node("p", [], ["in.md"]), sg("sub", child, ["x1", "x2"]), node("q", ["x1.md", "x2.md"], ["q.md"])],
      [ed("p", "sub", { label: "in" }), ed("sub", "q", { label: "out" })],
    );
    const flat = flattenGraph(parent);
    expect(flat.graph.nodes.map((n) => n.id).sort()).toEqual(["p", "q", "sub--e1", "sub--e2", "sub--x1", "sub--x2"]);
    const pairs = flat.graph.edges.map((e) => `${e.from}->${e.to}:${e.label}`).sort();
    expect(pairs).toEqual([
      "p->sub--e1:in", "p->sub--e2:in",
      "sub--e1->sub--x1:x", "sub--e2->sub--x2:x",
      "sub--x1->q:out", "sub--x2->q:out",
    ]);
    expect(flat.subgraphs.sub).toMatchObject({ prefix: "sub--", depth: 1, exits: ["sub--x1", "sub--x2"] });
  });

  it("keeps a route on the rewired edges", () => {
    const cond: GraphNode = {
      ...node("gate"), kind: "condition", prompt: "",
      output: { files: [], summary: true },
      condition: { routes: [{ name: "r", description: "d" }, { name: "s", description: "d" }] },
    };
    const parent = graph([cond, sg("sub", graph([node("leaf", [], ["x.md"])]), ["leaf"], { output: { files: ["x.md"], summary: true } })],
      [ed("gate", "sub", { route: "r" })]);
    const flat = flattenGraph(parent);
    expect(flat.graph.edges).toEqual([{ from: "gate", to: "sub--leaf", label: "x", route: "r" }]);
  });

  it("qualifies nested ids and records each level's prefix and depth", () => {
    const inner = graph([node("leaf", [], ["l.md"])]);
    const mid = graph([sg("inner", inner, ["leaf"], { output: { files: ["l.md"], summary: true } })]);
    const root = graph([sg("sub", mid, ["inner"], { output: { files: ["l.md"], summary: true } })]);
    const flat = flattenGraph(root);
    expect(flat.graph.nodes.map((n) => n.id)).toEqual(["sub--inner--leaf"]);
    expect(flat.subgraphs.sub).toMatchObject({ prefix: "sub--", depth: 1, exits: ["sub--inner--leaf"] });
    expect(flat.subgraphs["sub--inner"]).toMatchObject({ prefix: "sub--inner--", depth: 2, exits: ["sub--inner--leaf"] });
  });

  it("tracks members by exact id, so a root id equal to a nested subgraph's qualified id is not a member", () => {
    const inner = graph([node("leaf", [], ["l.md"])]);
    const mid = graph([sg("inner", inner, ["leaf"], { output: { files: ["l.md"], summary: true } })]);
    const root = graph([node("sub--inner"), sg("sub", mid, ["inner"], { output: { files: ["l.md"], summary: true } })]);
    const flat = flattenGraph(root);
    expect(flat.subgraphs.sub!.nodes).toEqual(["sub--inner--leaf"]);
    expect(flat.subgraphs["sub--inner"]!.nodes).toEqual(["sub--inner--leaf"]);
  });

  it("keeps the shallowest entry when two subgraphs share a qualified design id, whatever the node order", () => {
    const inner = graph([node("leaf", [], ["l.md"])]);
    const mid = graph([sg("inner", inner, ["leaf"], { output: { files: ["l.md"], summary: true } })]);
    const root = graph([
      sg("sub--inner", graph([node("leaf2", [], ["l2.md"])]), ["leaf2"], { output: { files: ["l2.md"], summary: true } }),
      sg("sub", mid, ["inner"], { output: { files: ["l.md"], summary: true } }),
    ]);
    for (const nodes of [root.nodes, [...root.nodes].reverse()])
      expect(flattenGraph({ ...root, nodes }).subgraphs["sub--inner"]).toMatchObject({ depth: 1, nodes: ["sub--inner--leaf2"] });
  });

  it("rejects two subgraphs whose qualified design ids collide", () => {
    const inner = graph([node("leaf", [], ["l.md"])]);
    const mid = graph([sg("inner", inner, ["leaf"], { output: { files: ["l.md"], summary: true } })]);
    const root = graph([
      sg("sub--inner", graph([node("leaf2", [], ["l2.md"])]), ["leaf2"], { output: { files: ["l2.md"], summary: true } }),
      sg("sub", mid, ["inner"], { output: { files: ["l.md"], summary: true } }),
    ]);
    const r = validateGraph(root);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join("\n")).toMatch(/qualified id "sub--inner" collides with subgraph/);
  });

  it("materialises the child's defaultModel on nodes without one", () => {
    const child: Graph = { ...graph([node("leaf", [], ["x.md"])]), defaultModel: "child-model" };
    const flat = flattenGraph(graph([sg("sub", child, ["leaf"])]));
    expect(flat.graph.nodes[0]!.model).toBe("child-model");
  });

  it("materialises the child's defaultRuntime on agent nodes without one", () => {
    const child: Graph = { ...graph([node("leaf", [], ["x.md"])]), defaultRuntime: "codex" };
    const flat = flattenGraph(graph([sg("sub", child, ["leaf"])]));
    expect(flat.graph.nodes[0]!.runtime).toBe("codex");
  });

  it("validates host isolation against a defaultRuntime inherited through nested subgraphs", () => {
    const leaf: GraphNode = { ...node("leaf", [], ["x.md"]), isolation: "host" };
    const mid: Graph = {
      ...graph([sg("inner", graph([leaf]), ["leaf"], { output: { files: ["x.md"], summary: true } })]),
      defaultRuntime: "codex",
    };
    const root = graph([sg("sub", mid, ["inner"], { output: { files: ["x.md"], summary: true } })]);
    const r = validateGraph(root);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join("\n")).toMatch(/external runtimes require container isolation/);
  });

  it("remaps flattened validation errors back to the subgraph path", () => {
    const child = graph(
      [node("e", [], ["e.md"]), node("b", ["c.md"], ["b.md"]), node("c", [], ["c.md"]), node("x", ["b.md", "c.md"], ["x.md"])],
      [ed("e", "b"), ed("b", "x"), ed("c", "x")],
    );
    const parent = graph([sg("sub", child, ["x"], { output: { files: ["x.md"], summary: true } })]);
    const r = validateGraph(parent);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.errors.join("\n")).toMatch(/node "sub › b": input "c.md" is not produced by any upstream node/);
      expect(r.errors.join("\n")).not.toMatch(/sub--/);
    }
  });

  it("keeps a subgraph exit's condition route on the rewired edge", () => {
    const parent = graph(
      [sg("sub", loopingChild(), [{ node: "c", route: "done" }]), node("q", [], ["q.md"])],
      [ed("sub", "q")],
    );
    expect(flattenGraph(parent).graph.edges).toContainEqual({ from: "sub--c", to: "q", label: "x", route: "done" });
    expect(validateGraph(parent)).toMatchObject({ ok: true });
  });

  it("treats a looping child's real entry as its entry, not its back-edge target", () => {
    const child = loopingChild();
    expect(validateGraph(child).ok).toBe(true);
    const parent = graph(
      [node("start", [], ["start.md"]), sg("sub", child, [{ node: "c", route: "done" }]), node("q", [], ["q.md"])],
      [ed("start", "sub"), ed("sub", "q")],
    );
    expect(flattenGraph(parent).graph.edges).toContainEqual({ from: "start", to: "sub--a", label: "x" });
    expect(validateGraph(parent)).toMatchObject({ ok: true });
  });
});
