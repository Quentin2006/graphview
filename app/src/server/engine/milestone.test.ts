import { describe, expect, it } from "vitest";
import { citedClauses, escalationText, graphMermaid, graphPrBody, graphPrInstructions, graphPrMessage, MERMAID_MAX_NODES, REVIEW_CONTRACT } from "./milestone.ts";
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

describe("review contract", () => {
  it("lists every numbered clause and requires a changes verdict to cite one", () => {
    const instructions = graphPrInstructions("Base rules");
    for (const [id] of REVIEW_CONTRACT) expect(instructions).toContain(`- ${id} `);
    expect(instructions).toContain("MUST cite at least one clause");
  });

  it("reads only known clauses from a summary", () => {
    expect(citedClauses("C2: the retry path has no test")).toEqual(["C2"]);
    expect(citedClauses("[C1] and C3 both stand")).toEqual(["C1", "C3"]);
    expect(citedClauses("C9 is not a clause, c2 is")).toEqual([]);
    expect(citedClauses("no clause at all")).toEqual([]);
  });

  it("passes prior rounds into the next review message", () => {
    const g = graph();
    const message = graphPrMessage({ graph: g, node: g.nodes[3]!, patch: "diff", summaries: [],
      base: "main", head: "gv/main", approval: false,
      history: [{ diffKey: "a", details: "C2: first" }, { diffKey: "b", details: "C3: second" }] });
    expect(message).toContain("# Prior review rounds");
    expect(message).toContain("Round 1: C2: first");
    expect(message).toContain("Round 2: C3: second");
  });

  it("omits the prior-rounds section on a first review", () => {
    const g = graph();
    expect(graphPrMessage({ graph: g, node: g.nodes[3]!, patch: "diff", summaries: [],
      base: "main", head: "gv/main", approval: false })).not.toContain("# Prior review rounds");
  });

  it("escalates with the round history and the latest feedback", () => {
    const text = escalationText([
      { diffKey: "a", details: "C2: one" }, { diffKey: "b", details: "C3: two" }, { diffKey: "c", details: "C2: three" },
    ], "C2: still broken");
    expect(text).toContain("Escalated");
    expect(text).toContain("3 review rounds");
    expect(text).toContain("Round 1: C2: one");
    expect(text).toContain("Round 3: C2: three");
    expect(text).toContain("Latest: C2: still broken");
  });
});
