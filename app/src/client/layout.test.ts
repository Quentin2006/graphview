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

  it("command cards reserve a line for the command", () => {
    expect(estimateNodeHeight("Test", true)).toBe(estimateNodeHeight("Test") + 15);
    const graph: Graph = {
      name: "cmd", goal: "", version: 1, parallelCap: 2,
      nodes: [node("a", "Test")].map((n) => ({ ...n, kind: "command" as const, command: "npm test" })),
      edges: [],
    };
    const pos = layoutGraph(graph);
    expect(pos.a!.y).toBe(20);
  });

  it("rows do not overlap vertically", () => {
    const long = "Implement the whole authentication flow including sessions, refresh tokens and logout";
    const graph: Graph = {
      name: "t", goal: "", version: 1, parallelCap: 2,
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
