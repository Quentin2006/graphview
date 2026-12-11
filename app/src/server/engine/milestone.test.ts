import { describe, expect, it } from "vitest";
import { graphMermaid, graphPrBody, MERMAID_MAX_NODES } from "./milestone.ts";
import type { Graph } from "../../shared/types.ts";

const node = (id: string, extra: Partial<Graph["nodes"][number]> = {}) => ({
  id, title: id, prompt: "", input: { files: [] }, output: { files: [], summary: true as const }, ...extra,
});
const graph = (over: Partial<Graph> = {}): Graph => ({
  name: "g", goal: "goal", version: 1,
  nodes: [
    node("a"),
    node("decide", { kind: "condition", condition: { routes: [{ name: "yes", description: "y" }, { name: "no", description: "n" }] } }),
    node("yes-branch"),
    node("ship", { kind: "milestone" }),
  ],
  edges: [
    { from: "a", to: "decide", label: "summary" },
    { from: "decide", to: "yes-branch", label: "", route: "yes" },
    { from: "yes-branch", to: "ship", label: "", fork: true },
  ],
  ...over,
});

describe("graphMermaid", () => {
  it("emits node kinds and route/fork edge labels, sanitizing titles and ids", () => {
    const m = graphMermaid(graph({ nodes: [node("a-b", { title: 'Say "hi"\nnow' }), node("ship", { kind: "milestone" })], edges: [{ from: "a-b", to: "ship", label: "" }] }));
    expect(m).toContain("flowchart TD");
    expect(m).toContain('a_b["Say hi now (agent)"]');
    expect(m).toContain('ship["ship (milestone)"]');
    expect(m).toContain("a_b --> ship");
  });
  it("labels route and fork edges", () => {
    const m = graphMermaid(graph());
    expect(m).toContain('decide["decide (condition)"]');
    expect(m).toContain("-->|route: yes|");
    expect(m).toContain("-->|fork|");
  });
  it("caps nodes past the limit and notes the truncation", () => {
    const many = Array.from({ length: MERMAID_MAX_NODES + 5 }, (_, i) => node(`n${i}`));
    const m = graphMermaid(graph({ nodes: many, edges: many.slice(1).map((n, i) => ({ from: `n${i}`, to: n.id, label: "" })) }));
    expect(m).toContain(`showing ${MERMAID_MAX_NODES} of ${MERMAID_MAX_NODES + 5} nodes`);
    expect(m).not.toContain(`n${MERMAID_MAX_NODES + 4}["`);
    expect(graphPrBody("summary", graph({ nodes: many, edges: [] }))).toContain("Diagram truncated");
  });
});

describe("graphPrBody", () => {
  it("keeps the summary and wraps the diagram in a mermaid fence", () => {
    const body = graphPrBody("Approved: looks good.", graph());
    expect(body.startsWith("Approved: looks good.")).toBe(true);
    expect(body).toContain("```mermaid\nflowchart TD");
    expect(body).toContain("```");
    expect(body).not.toContain("Diagram truncated");
  });
});
