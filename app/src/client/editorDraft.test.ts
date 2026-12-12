// The node editor must save and restore exactly the edge fields it shows: a dropped outcome would
// silently turn a failure edge into an ordinary dependency.
import { describe, expect, it } from "vitest";
import { edgeForGraph, shapeIncident } from "./editorDraft.ts";
import type { GraphEdge, GraphNode } from "../shared/types.ts";

const node = (id: string, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...extra,
});

describe("edgeForGraph", () => {
  it("keeps a failure edge's outcome and drops fork and route", () => {
    const e: GraphEdge = { from: "a", to: "b", label: "x", on: "failure", fork: true, route: "r" };
    expect(edgeForGraph(e, node("a"))).toEqual({ from: "a", to: "b", label: "x", on: "failure" });
  });

  it("keeps fork on a success edge and route on a condition edge", () => {
    expect(edgeForGraph({ from: "a", to: "b", label: "", fork: true }, node("a"))).toMatchObject({ fork: true });
    const cond = node("c", { kind: "condition", condition: { routes: [{ name: "yes", description: "" }] } });
    expect(edgeForGraph({ from: "c", to: "b", label: "", route: "yes", fork: true }, cond)).toEqual({ from: "c", to: "b", label: "", route: "yes" });
  });
});

describe("shapeIncident", () => {
  it("restores a persisted failure edge instead of dropping its outcome", () => {
    const restored = shapeIncident([{ from: "a", to: "b", label: "", on: "failure" }], []);
    expect(restored).toEqual([{ from: "a", to: "b", label: "", on: "failure" }]);
  });

  it("keeps fork and route on restored success edges", () => {
    expect(shapeIncident([{ from: "a", to: "b", label: "x", fork: true, route: "yes" }], []))
      .toEqual([{ from: "a", to: "b", label: "x", fork: true, route: "yes" }]);
  });

  it("falls back to the original list when nothing valid was saved", () => {
    const orig: GraphEdge[] = [{ from: "a", to: "b", label: "kept" }];
    expect(shapeIncident(undefined, orig)).toBe(orig);
    expect(shapeIncident([{ nope: true }], orig)).toEqual([]);
  });
});
