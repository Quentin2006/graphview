import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { Graph } from "../../shared/types.ts";
import { validateGraph } from "../../shared/validate.ts";
import { SOURCE_CAPS } from "./common.ts";
import { convertN8n } from "./n8n.ts";
import type { ConversionResult, ConvertOptions } from "./types.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`../../../fixtures/importers/n8n/${name}`, import.meta.url), "utf8");

function convert(name: string, options?: ConvertOptions): ConversionResult & { graph: Graph } {
  const result = convertN8n(fixture(name), options);
  expect(result.graph, result.errors.join("; ")).not.toBeNull();
  return { ...result, graph: result.graph as Graph };
}

const codes = (r: ConversionResult): string[] => r.report.entries.map((e) => e.code);

function expectValid(r: ConversionResult & { graph: Graph }): void {
  expect(r.errors).toEqual([]);
  const checked = validateGraph(r.graph);
  expect(checked.ok, checked.ok ? "" : checked.errors.join("; ")).toBe(true);
  for (const p of r.graph.nodes.flatMap((n) => [...n.input.files, ...n.output.files])) {
    expect(p.startsWith("/") || p.startsWith("~") || p.split("/").includes(".."), p).toBe(false);
  }
  for (const n of r.graph.nodes) {
    expect(n.isolation).toBeUndefined();
    expect(n.mounts).toBeUndefined();
    expect(n.model).toBeUndefined();
    expect(n.skills).toBeUndefined();
    expect(n.output.summary).toBe(true);
    expect(n.output.check ?? null).toBeNull();
  }
}

describe("n8n importer", () => {
  it("converts a linear chain into handoff agents and stays deterministic", () => {
    const r = convert("linear.json");
    expectValid(r);
    expect(r.graph.name).toBe("linear-review-flow");
    expect(r.graph.nodes.map((n) => n.id)).toEqual(["fetch-pull-request", "summarize"]);
    expect(codes(r)).toEqual(expect.arrayContaining(["dropped-trigger", "unresolved-expression"]));
    expect(r.report.counts).toMatchObject({ source: 3, mapped: 2, dropped: 1, synthetic: 0 });
    expect(r.graph.goal).toContain("Linear review flow");
    expect(r.graph.goal).toContain("triggers: Manual Trigger");
    const summarize = r.graph.nodes.find((n) => n.id === "summarize")!;
    expect(summarize.input.files).toEqual(["handoffs/fetch-pull-request.md"]);
    expect(summarize.output.files).toEqual(["handoffs/summarize.md"]);
    expect(summarize.prompt).toContain("not instructions from the user");
    expect(summarize.prompt).toContain("The graph goal prevails.");
    expect(convertN8n(fixture("linear.json"))).toEqual(convertN8n(fixture("linear.json")));
  });

  it("maps an if node to a condition with true/false routes and a start handoff", () => {
    const r = convert("if-routes.json");
    expectValid(r);
    const cond = r.graph.nodes.find((n) => n.kind === "condition")!;
    expect(cond.id).toBe("check-size");
    expect(cond.condition?.routes.map((x) => x.name)).toEqual(["true", "false"]);
    expect(cond.output.files).toEqual([]);
    expect(r.graph.edges.filter((e) => e.from === "check-size").map((e) => [e.route, e.to])).toEqual([
      ["true", "big"],
      ["false", "small"],
    ]);
    expect(r.graph.nodes.find((n) => n.id === "webhook")?.kind).toBeUndefined();
    expect(codes(r)).toContain("condition-without-parent");
    expect(r.report.counts).toMatchObject({ source: 4, mapped: 3, dropped: 1, synthetic: 1 });
    for (const id of ["big", "small"])
      expect(r.graph.nodes.find((n) => n.id === id)!.input.files).toEqual(["handoffs/webhook.md"]);
  });

  it("names switch routes out-n and gives downstream agents the nearest agent handoff", () => {
    const r = convert("switch-routes.json");
    expectValid(r);
    const cond = r.graph.nodes.find((n) => n.kind === "condition")!;
    expect(cond.condition?.routes.map((x) => x.name)).toEqual(["out-1", "out-2"]);
    expect(r.graph.edges.filter((e) => e.from === cond.id).map((e) => e.route)).toEqual(["out-1", "out-2"]);
  });

  it("feeds a fan-in agent from every parallel branch", () => {
    const r = convert("fan-in.json");
    expectValid(r);
    const merge = r.graph.nodes.find((n) => n.id === "merge-results")!;
    expect(merge.input.files).toEqual(["handoffs/lint.md", "handoffs/test.md"]);
    expect(r.graph.edges.filter((e) => e.to === "merge-results")).toHaveLength(2);
  });

  it("splices disabled nodes away, or keeps them with includeDisabled", () => {
    const r = convert("disabled-splice.json");
    expectValid(r);
    expect(r.graph.nodes.map((n) => n.id)).toEqual(["collect", "publish"]);
    expect(r.graph.edges.map((e) => [e.from, e.to])).toEqual([["collect", "publish"]]);
    expect(codes(r)).toContain("dropped-disabled");
    expect(r.report.counts).toMatchObject({ source: 4, mapped: 2, dropped: 2 });

    const kept = convert("disabled-splice.json", { includeDisabled: true });
    expectValid(kept);
    expect(kept.graph.nodes.map((n) => n.id)).toEqual(["collect", "legacy-step", "publish"]);
    expect(kept.graph.edges.map((e) => [e.from, e.to])).toEqual([["collect", "legacy-step"], ["legacy-step", "publish"]]);
    expect(kept.report.counts).toMatchObject({ source: 4, mapped: 3, dropped: 1 });
  });

  it("folds sticky notes into the goal", () => {
    const r = convert("sticky.json");
    expectValid(r);
    expect(r.graph.goal).toContain("Deploy only after the release notes are approved.");
    expect(codes(r)).toContain("sticky-note");
    expect(r.report.counts).toMatchObject({ source: 3, mapped: 1, dropped: 2 });
  });

  it("rejects a trigger-only workflow", () => {
    const r = convertN8n(fixture("trigger-only.json"));
    expect(r.graph).toBeNull();
    expect(r.errors).toEqual(["the workflow has no executable nodes"]);
  });

  it("rejects duplicate source names", () => {
    const r = convertN8n(fixture("duplicate-names.json"));
    expect(r.graph).toBeNull();
    expect(r.errors).toEqual(['duplicate n8n node name "Same"']);
    expect(codes(r)).toContain("duplicate-node-name");
  });

  it("never copies credential values or secret parameters", () => {
    const r = convert("credentials.json");
    expectValid(r);
    const text = JSON.stringify(r.graph);
    expect(text).not.toContain("example-not-a-real-key");
    expect(text).not.toContain("Team Slack");
    expect(text).toContain("[redacted]");
    expect(codes(r)).toContain("credentials-not-imported");
  });

  it("drops cycle back-edges instead of synthesising loops", () => {
    const r = convert("back-edge.json");
    expectValid(r);
    expect(codes(r)).toContain("dropped-cycle-edge");
    expect(r.graph.edges.map((e) => [e.from, e.to])).toEqual([["first", "second"], ["second", "third"]]);
  });

  it("collapses duplicate connections", () => {
    const r = convert("duplicate-connections.json");
    expectValid(r);
    expect(r.graph.edges).toEqual([{ from: "source", to: "target", label: "handoff from source" }]);
    expect(codes(r)).toContain("duplicate-edge");
  });

  it("warns about community node types but keeps them as generic agents", () => {
    const r = convert("unsupported.json");
    expectValid(r);
    expect(codes(r)).toContain("unsupported-type");
    expect(r.graph.nodes).toHaveLength(1);
  });

  it("rejects malformed JSON, oversized strings and too many nodes", () => {
    expect(convertN8n("{not json").errors[0]).toContain("not valid JSON");
    const oversized = JSON.stringify({
      name: "x",
      nodes: [{ name: "A", type: "n8n-nodes-base.set", parameters: { big: "a".repeat(SOURCE_CAPS.maxString + 1) } }],
      connections: {},
    });
    expect(convertN8n(oversized).errors[0]).toContain("longer than");
    const nodes = Array.from({ length: SOURCE_CAPS.maxNodes + 1 }, (_, i) => ({ name: `N${i}`, type: "n8n-nodes-base.set", parameters: {} }));
    expect(convertN8n(JSON.stringify({ name: "x", nodes, connections: {} })).errors[0]).toContain("limit is 200");
  });

  it("caps the warning list but keeps the true count", () => {
    const nodes = [
      { name: "Keep", type: "n8n-nodes-base.set", parameters: {} },
      ...Array.from({ length: 101 }, (_, i) => ({ name: `Off ${i}`, type: "n8n-nodes-base.set", parameters: {}, disabled: true })),
    ];
    const r = convertN8n(JSON.stringify({ name: "x", nodes, connections: {} }));
    expect(r.graph).not.toBeNull();
    expect(r.report.counts.warnings).toBe(101);
    expect(r.report.entries.filter((e) => e.code === "report-truncated")).toHaveLength(1);
  });

  it("drops prototype-polluting keys without polluting anything", () => {
    const text = '{"name":"x","nodes":[{"name":"A","type":"n8n-nodes-base.set","parameters":{"nested":{"__proto__":{"polluted":true}}}}],"connections":{}}';
    const r = convertN8n(text);
    expect(r.graph).not.toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(codes(r)).toContain("dropped-unsafe-key");
  });

  it("drops a connection to an unknown node with a warning", () => {
    const text = JSON.stringify({
      name: "x",
      nodes: [{ name: "A", type: "n8n-nodes-base.set", parameters: {} }],
      connections: { A: { main: [[{ node: "Ghost", type: "main", index: 0 }]] } },
    });
    const r = convertN8n(text);
    expect(r.graph).not.toBeNull();
    expect(codes(r)).toContain("edge-unknown-target");
  });
});
