import { describe, expect, it } from "vitest";
import type { Graph } from "../shared/types.ts";
import { NODE_H, NODE_W, estimateNodeHeight, layoutGraph } from "./layout.ts";

const node = (id: string, title: string) => ({
  id, title, prompt: "", input: { files: [] }, output: { files: [], summary: true as const },
});

describe("layout", () => {
  it("long titles produce taller nodes", () => {
    expect(estimateNodeHeight("Short")).toBe(NODE_H);
    expect(estimateNodeHeight("A very long node title that needs to wrap over several lines of the card".repeat(2)))
      .toBeGreaterThan(NODE_H + 30);
  });

  it("cards with a detail line reserve room for it", () => {
    expect(estimateNodeHeight("Test", true)).toBe(estimateNodeHeight("Test") + 15);
    const graph: Graph = {
      name: "single", goal: "", version: 1,
      nodes: [node("a", "Test")],
      edges: [],
    };
    const pos = layoutGraph(graph);
    expect(pos.a!.y).toBe(20);
  });

  it("shaped cards reserve room for slanted sides when titles wrap", () => {
    const title = "Review the full authentication flow before merging the release branch";
    const shaped = { ...node("c", title), kind: "condition" as const, condition: { routes: [] } };
    expect(estimateNodeHeight(title, false, shaped)).toBeGreaterThan(estimateNodeHeight(title));
    expect(estimateNodeHeight("Short", false, shaped)).toBe(NODE_H);
  });

  it("condition cards reserve a line for route names without changing width", () => {
    const graph: Graph = {
      name: "cond", goal: "", version: 1, 
      nodes: [node("check", "Check")].map((n) => ({ ...n, kind: "condition" as const,
        condition: { routes: [{ name: "pass", description: "p" }, { name: "fail", description: "f" }] } })),
      edges: [],
    };
    expect(estimateNodeHeight("Check", true)).toBe(estimateNodeHeight("Check") + 15);
    const pos = layoutGraph(graph);
    expect(pos.check!.y).toBe(20);
    expect(NODE_W).toBe(240); // card width never changes for conditions
  });

  it("reserves detail rows that the canvas adds for branches and diff fields", () => {
    const title = "A card title long enough that the extra detail row pushes it into the next row";
    const graph: Graph = {
      name: "details", goal: "", version: 1, 
      nodes: [node("a", title), node("b", "B")],
      edges: [{ from: "a", to: "b", label: "x" }],
    };
    const plain = layoutGraph(graph);
    const withDetail = layoutGraph(graph, new Map([["a", 2]]));
    expect(withDetail.b!.y).toBeGreaterThanOrEqual(
      plain.a!.y + estimateNodeHeight(title, 2));
  });

  it("ignores a route back-edge for row depth and horizontal ordering", () => {
    const graph: Graph = {
      name: "loop", goal: "", version: 1,
      nodes: [node("draft", "Draft"), { ...node("gate", "Route"), kind: "condition",
        condition: { routes: [{ name: "retry", description: "Iterate" }, { name: "ok", description: "Exit" }] } }, node("done", "Finish")],
      edges: [{ from: "draft", to: "gate", label: "" }, { from: "gate", to: "done", label: "", route: "ok" }],
    };
    const withBackEdge = { ...graph, edges: [...graph.edges, { from: "gate", to: "draft", label: "", route: "retry" }] };
    const pos = layoutGraph(withBackEdge);
    expect(pos).toEqual(layoutGraph(graph));
    expect(pos.draft!.y).toBeLessThan(pos.gate!.y);
    expect(pos.gate!.y).toBeLessThan(pos.done!.y);
  });

  it("prefers proposed edges when a removed edge would make an overlay cyclic", () => {
    const union: Graph = { name: "overlay", goal: "", version: 1, nodes: [node("a", "A"), node("b", "B")],
      edges: [{ from: "b", to: "a", label: "" }, { from: "a", to: "b", label: "" }] };
    const pos = layoutGraph(union);
    expect(pos.b!.y).toBeLessThan(pos.a!.y);
  });

  it("rows do not overlap vertically", () => {
    const long = "Implement the whole authentication flow including sessions, refresh tokens and logout";
    const graph: Graph = {
      name: "t", goal: "", version: 1, 
      nodes: [node("a", long), node("b", "B"), node("c", long), node("d", "D")],
      edges: [
        { from: "a", to: "c", label: "x" }, { from: "b", to: "c", label: "y" }, { from: "c", to: "d", label: "z" },
      ],
    };
    const pos = layoutGraph(graph);
    const h = (id: string) => estimateNodeHeight(graph.nodes.find((n) => n.id === id)!.title);
    expect(pos.c!.y).toBeGreaterThanOrEqual(pos.a!.y + h("a"));
    expect(pos.d!.y).toBeGreaterThanOrEqual(pos.c!.y + h("c"));
    expect(Math.abs(pos.a!.x - pos.b!.x)).toBeGreaterThanOrEqual(NODE_W);
  });
});
