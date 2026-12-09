import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { buildPlanDiagramHtml } from "./PlanDiagram.tsx";

const n = (id: string, title = id): GraphNode => ({
  id, title, prompt: "", input: { files: [] }, output: { files: [], summary: true },
});
const graph = (nodes: GraphNode[], edges: Graph["edges"] = []): Graph => ({
  name: "g", goal: "", version: 1, nodes, edges,
});

describe("buildPlanDiagramHtml caps", () => {
  it("renders SVG + cards for a small graph", () => {
    const html = buildPlanDiagramHtml(graph([n("a", "Alpha"), n("b", "Beta")], [{ from: "a", to: "b", label: "" }]));
    expect(html).toContain("<svg");
    expect(html).toContain('class="card"');
    expect(html).toContain("Alpha");
    expect(html).not.toContain("Diagram omitted");
  });

  it("omits the diagram past 80 nodes, listing titles without SVG", () => {
    const nodes = Array.from({ length: 81 }, (_, i) => n(`n${i}`, `Node ${i}`));
    const html = buildPlanDiagramHtml(graph(nodes));
    expect(html).toContain("Diagram omitted for large graph (81 nodes)");
    expect(html).toContain("Node 80");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain('class="card"');
  });

  it("omits the diagram past 240 edges", () => {
    const edges = Array.from({ length: 241 }, () => ({ from: "a", to: "b", label: "" }));
    const html = buildPlanDiagramHtml(graph([n("a"), n("b")], edges));
    expect(html).toContain("Diagram omitted for large graph (2 nodes)");
    expect(html).not.toContain("<svg");
  });

  it("omits the diagram past 24 loops (self-edges)", () => {
    const edges = Array.from({ length: 25 }, () => ({ from: "a", to: "a", label: "" }));
    const html = buildPlanDiagramHtml(graph([n("a")], edges));
    expect(html).toContain("Diagram omitted for large graph (1 nodes)");
    expect(html).not.toContain("<svg");
  });

  it("stops adding cards past the HTML budget with a note", () => {
    const nodes = Array.from({ length: 80 }, (_, i) => n(`n${i}`, `Node${i}-` + "x".repeat(5000)));
    const html = buildPlanDiagramHtml(graph(nodes));
    expect(html.length).toBeLessThan(205_000);
    expect(html).toContain("Node0-");
    expect(html).not.toContain("Node79-");
    expect(html).toContain("diagram truncated for size");
  });
});
