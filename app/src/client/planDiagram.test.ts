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

  it("uses the blue marker (matching the route stroke) for route edges, grey for plain edges", () => {
    const html = buildPlanDiagramHtml(graph([n("a"), n("b"), n("c")], [
      { from: "a", to: "b", label: "", route: "yes" },
      { from: "b", to: "c", label: "" },
    ]));
    const routePath = html.match(/<path class="edge route"[^>]*marker-end="([^"]+)"/);
    const plainPath = html.match(/<path class="edge " d="[^"]*" marker-end="([^"]+)"/);
    expect(routePath?.[1]).toBe("url(#ar)");
    expect(plainPath?.[1]).toBe("url(#a)");
    // Light fill matches .edge.route stroke; dark-mode CSS recolours the marker to the dark stroke.
    expect(html).toContain('<marker id="ar"');
    expect(html).toContain('fill="#4a90d9"');
    expect(html).toContain(".edge.route{stroke:#4a90d9");
    expect(html).toContain("#ar path{fill:#5b9bd5}");
    expect(html).toContain(".edge.route{stroke:#5b9bd5}");
  });

  it("keeps the layout bbox at px size so wide graphs scroll instead of clipping", () => {
    const html = buildPlanDiagramHtml(graph([n("a", "Alpha"), n("b", "Beta")], [{ from: "a", to: "b", label: "" }]));
    // No max-width cap on the stage and no width:100% on the SVG: the wrap + svg stay at bbox px
    // and the body's overflow:auto scrolls them inside the panel iframe.
    expect(html).toContain(".wrap{position:relative}");
    expect(html).not.toContain("max-width:100%");
    expect(html).toContain("svg{position:absolute;left:0;top:0;overflow:visible}");
    expect(html).toContain("body{font:12px/1.45 system-ui,sans-serif;background:#fff;color:#1c1e21;overflow:auto}");
    const viewBox = html.match(/<svg width="([\d.]+)" height="([\d.]+)" viewBox="0 0 ([\d.]+) ([\d.]+)"/);
    const wrap = html.match(/class="wrap" style="width:([\d.]+)px;height:([\d.]+)px"/);
    expect(viewBox).toBeTruthy();
    expect(wrap).toBeTruthy();
    // SVG width/height/viewBox and the wrap all span the same layout bbox (covers a 240px card).
    expect(viewBox![1]).toBe(wrap![1]);
    expect(viewBox![3]).toBe(wrap![1]);
    expect(viewBox![2]).toBe(wrap![2]);
    expect(viewBox![4]).toBe(wrap![2]);
    expect(Number(viewBox![1])).toBeGreaterThanOrEqual(240);
    expect(Number(viewBox![2])).toBeGreaterThanOrEqual(56);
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
