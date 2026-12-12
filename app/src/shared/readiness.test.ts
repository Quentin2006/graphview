import { describe, expect, it } from "vitest";
import { mergeReadiness, readinessSummary, upstreamNodes, type ReadinessNode } from "./readiness.ts";
import type { Graph } from "./types.ts";

const graph: Graph = {
  name: "g", goal: "g", version: 1,
  nodes: ["a", "b", "m", "c"].map((id) => ({
    id, title: id, prompt: "", input: { files: [] },
    output: { files: [], summary: true, ...(id === "a" || id === "b" ? { check: "true" } : {}) },
    ...(id === "m" ? { kind: "milestone" as const } : {}),
  })),
  edges: [{ from: "a", to: "m", label: "" }, { from: "b", to: "m", label: "" }],
};

const node = (id: string, extra: Partial<ReadinessNode> = {}): ReadinessNode =>
  ({ id, title: id, status: "done", hasCheck: id === "a" || id === "b", ...extra });
const nodes = (over: Record<string, Partial<ReadinessNode>> = {}) => Object.fromEntries(
  ["a", "b", "m", "c"].map((id) => [id, node(id, over[id])]));

describe("upstreamNodes", () => {
  it("walks incoming edges only, excluding the milestone and unrelated nodes", () => {
    expect(new Set(upstreamNodes(graph, "m"))).toEqual(new Set(["a", "b"]));
    expect(upstreamNodes(graph, "a")).toEqual([]);
  });

  it("terminates on a loop", () => {
    const loop: Graph = { ...graph, edges: [
      { from: "a", to: "b", label: "" }, { from: "b", to: "a", label: "" }, { from: "b", to: "m", label: "" },
    ] };
    expect(new Set(upstreamNodes(loop, "m"))).toEqual(new Set(["a", "b"]));
  });
});

describe("mergeReadiness", () => {
  it("is ready when every upstream node is accepted", () => {
    const r = mergeReadiness(graph, "m", nodes());
    expect(r.blocked).toBe(false);
    expect(r.overridden).toBe(false);
    expect(r.items.map((i) => i.id)).toEqual(["a", "b"]);
    expect(r.items.every((i) => i.reviewed && i.verified && i.check === "passed")).toBe(true);
  });

  it("ignores nodes outside the milestone's upstream", () => {
    expect(mergeReadiness(graph, "m", nodes({ c: { status: "failed" } })).blocked).toBe(false);
  });

  it("blocks on an unfinished node and reports whether its check ran or failed", () => {
    const waiting = mergeReadiness(graph, "m", nodes({ b: { status: "waiting" } }));
    expect(waiting.blocked).toBe(true);
    expect(waiting.items.find((i) => i.id === "b")).toMatchObject({ check: "not-run", verified: false });
    expect(waiting.items.find((i) => i.id === "b")!.reasons.join(" ")).toMatch(/not finished \(waiting\).*check has not run/);

    const failed = mergeReadiness(graph, "m", nodes({ b: { status: "waiting", checkFailures: 2 } }));
    expect(failed.items.find((i) => i.id === "b")).toMatchObject({ check: "failed" });
    expect(failed.items.find((i) => i.id === "b")!.reasons.join(" ")).toContain("2 failed checks");
  });

  it("reports conflicts and unresolved findings as blockers", () => {
    const r = mergeReadiness(graph, "m", nodes({
      a: { status: "running", conflicts: ["same.txt"], findings: 1 },
    }));
    const a = r.items.find((i) => i.id === "a")!;
    expect(a.verified).toBe(false);
    expect(a.reasons.join(" ")).toMatch(/merge conflict: same\.txt/);
    expect(a.reasons.join(" ")).toContain("1 unresolved finding");
  });

  it("lets an override through only for the blocked set it covered", () => {
    const blocked = mergeReadiness(graph, "m", nodes({ b: { status: "failed" } }));
    expect(blocked.blocked).toBe(true);
    const override = { node: "m", fingerprint: blocked.fingerprint, at: "2026-01-01T00:00:00.000Z", reason: "known flake" };
    const overridden = mergeReadiness(graph, "m", nodes({ b: { status: "failed" } }), [override]);
    expect(overridden).toMatchObject({ blocked: true, overridden: true, override });
    // A different blocked set (another node fails too) is not covered by the old override.
    const changed = mergeReadiness(graph, "m", nodes({ a: { status: "waiting" }, b: { status: "failed" } }), [override]);
    expect(changed.overridden).toBe(false);
    // Overrides for another milestone do not apply here.
    expect(mergeReadiness(graph, "m", nodes({ b: { status: "failed" } }), [{ ...override, node: "other" }]).overridden).toBe(false);
  });

  it("carries the graph-level verify suite", () => {
    expect(mergeReadiness({ ...graph, verify: ["npm test"] }, "m", nodes()).verify).toEqual(["npm test"]);
    expect(mergeReadiness(graph, "m", nodes()).verify).toEqual([]);
  });

  it("summarizes the blockers", () => {
    const text = readinessSummary(mergeReadiness(graph, "m", nodes({ b: { status: "failed" } })));
    expect(text).toContain("Merge blocked: 1 upstream node unverified.");
    expect(text).toContain("- b:");
    expect(text).toContain("override");
  });
});
