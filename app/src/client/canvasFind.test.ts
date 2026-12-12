import { describe, expect, it } from "vitest";
import { findNodes, type FindNode } from "./canvasFind.ts";

const nodes: FindNode[] = [
  { id: "plan", title: "Plan the work", kind: "Command", status: "waiting" },
  { id: "impl", title: "Implement feature", kind: "Agent", status: "running" },
  { id: "check", title: "Check results", kind: "Condition", status: "done" },
];

describe("findNodes", () => {
  it("matches id, title, kind and status case-insensitively", () => {
    expect(findNodes(nodes, "PLAN")).toEqual(["plan"]);
    expect(findNodes(nodes, "implement")).toEqual(["impl"]);
    expect(findNodes(nodes, "condition")).toEqual(["check"]);
    expect(findNodes(nodes, "RUNNING")).toEqual(["impl"]);
  });

  it("returns every match in graph order", () => {
    expect(findNodes(nodes, "e")).toEqual(["plan", "impl", "check"]);
  });

  it("treats an empty or whitespace query as no match", () => {
    expect(findNodes(nodes, "")).toEqual([]);
    expect(findNodes(nodes, "   ")).toEqual([]);
  });

  it("returns nothing when no field matches", () => {
    expect(findNodes(nodes, "zzz")).toEqual([]);
  });
});
