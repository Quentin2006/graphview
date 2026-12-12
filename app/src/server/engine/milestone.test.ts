import { describe, expect, it } from "vitest";
import { findingOwner, graphMermaid, graphPrBody, MERMAID_MAX_NODES, parseBugbotFindings } from "./milestone.ts";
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

describe("parseBugbotFindings", () => {
  const good = { severity: "high", file: "./src/a.ts", line: 3, title: "Command injection", explanation: "user input reaches exec", suggestedFix: "pass argv" };
  it("normalizes a valid reviewer output", () => {
    const parsed = parseBugbotFindings([good, { ...good, severity: "LOW", line: null }]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.findings[0]).toMatchObject({ id: "bugbot-1", severity: "high", file: "src/a.ts", line: 3 });
    expect(parsed.findings[1]).toMatchObject({ id: "bugbot-2", severity: "low", line: null });
  });
  it("fails safe on malformed output instead of keeping a partial review", () => {
    for (const bad of [
      "not a list",
      [{ ...good, severity: "urgent" }],
      [{ ...good, file: "/etc/passwd" }],
      [{ ...good, file: "../outside.ts" }],
      [{ ...good, title: "  " }],
      [{ ...good, line: 0 }],
    ]) {
      const parsed = parseBugbotFindings(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.error).toMatch(/^Bugbot output is malformed:/);
    }
  });
});

describe("findingOwner", () => {
  const g = graph({ nodes: [
    node("a", { output: { files: ["src/**/*.ts"], summary: true } }),
    node("b", { output: { files: ["src/b.ts"], summary: true } }),
    node("ship", { kind: "milestone" }),
  ], edges: [] });
  const rec = (status: string, finishedAt: string | null, outputFiles: string[] | null = null) => ({ status, finishedAt, outputFiles });
  it("picks the latest finisher whose outputs cover the file", () => {
    expect(findingOwner(g, { a: rec("done", "2026-01-01T00:00:00Z"), b: rec("done", "2026-01-02T00:00:00Z") }, "src/b.ts")).toBe("b");
    expect(findingOwner(g, { a: rec("done", "2026-01-03T00:00:00Z"), b: rec("done", "2026-01-02T00:00:00Z") }, "src/b.ts")).toBe("a");
  });
  it("ignores unfinished nodes and returns null when nobody owns the file", () => {
    expect(findingOwner(g, { a: rec("running", null), b: rec("done", "2026-01-02T00:00:00Z") }, "src/c.ts")).toBeNull();
    expect(findingOwner(g, { a: rec("done", "2026-01-01T00:00:00Z", ["other.md"]) }, "other.md")).toBe("a");
  });
  it("restricts candidates to the milestone's upstream scope", () => {
    const recs = { a: rec("done", "2026-01-03T00:00:00Z"), b: rec("done", "2026-01-02T00:00:00Z") };
    expect(findingOwner(g, recs, "src/b.ts", new Set(["b"]))).toBe("b");
    expect(findingOwner(g, recs, "src/b.ts", new Set())).toBeNull();
  });
});
