import { describe, expect, it } from "vitest";
import { compileSpec, parseRequirementResults, specCoverage, specCoverageGraph, validateSpec, type ProjectSpec } from "./spec.ts";
import { validateGraph } from "./validate.ts";

const spec: ProjectSpec = {
  requirements: [{ id: "R1", text: "Save a document" }, { id: "R2", text: "Review it" }],
  design: ["Use a single output file"],
  tasks: [
    { id: "T1", title: "Draft", description: "Write the document", requirements: ["R1"], dependsOn: [], outputs: ["draft.md"] },
    { id: "T2", title: "Review", description: "Review the document", requirements: ["R2"], dependsOn: ["T1"], outputs: ["review.md"] },
  ],
};

describe("spec-first", () => {
  it("validates IDs and acyclic task dependencies", () => {
    expect(validateSpec(spec)).toEqual([]);
    expect(validateSpec({ ...spec, tasks: [{ ...spec.tasks[0]!, dependsOn: ["T9"] }] })).toContain("T1 depends on unknown task T9");
    expect(validateSpec({ ...spec, tasks: spec.tasks.map((t) => ({ ...t, dependsOn: t.id === "T1" ? ["T2"] : ["T1"] })) }).join(" ")).toMatch(/cycle/);
  });

  it("returns errors instead of throwing on malformed specs (raw or on-disk input)", () => {
    const task = spec.tasks[0]!;
    const bad: unknown[] = [
      null, "x", 42, [], {},
      { ...spec, tasks: [{ ...task, dependsOn: undefined }] },
      { ...spec, tasks: [{ ...task, dependsOn: "T1" }] },
      { ...spec, tasks: [{ ...task, dependsOn: 42 }] },
      { ...spec, tasks: [{ ...task, dependsOn: [42, null] }] },
      { ...spec, tasks: [{ ...task, requirements: "R1", outputs: 7 }] },
      { ...spec, tasks: [null, "T1", 42, []] },
      { ...spec, requirements: [null, "R1", { id: ["R1"], text: "x" }] },
      { ...spec, tasks: [{ ...task, id: ["T1"] }] },
      { ...spec, design: "nope", requirements: "nope" },
    ];
    for (const value of bad) expect(validateSpec(value).length).toBeGreaterThan(0);
    expect(validateSpec(bad[5])).toContain("tasks[0].dependsOn must be an array of task IDs");
  });

  it("compiles stable task-linked nodes and dependencies into a graph", () => {
    const graph = compileSpec("guide", "Write and review", spec);
    expect(graph).toMatchObject({
      nodes: [{ id: "t1", taskIds: ["T1"] }, { id: "t2", taskIds: ["T2"] }, { id: "spec-coverage", kind: "milestone" }],
      edges: [{ from: "t1", to: "t2" }, { from: "t2", to: "spec-coverage" }],
    });
    expect(validateGraph(graph)).toMatchObject({ ok: true });
  });

  it("compiles repeated task dependencies into one edge", () => {
    const repeated = { ...spec, tasks: spec.tasks.map((task) => task.id === "T2" ? { ...task, dependsOn: ["T1", "T1"] } : task) };
    const graph = compileSpec("guide", "Write and review", repeated);
    expect(graph.edges.filter((edge) => edge.from === "t1" && edge.to === "t2")).toHaveLength(1);
    expect(validateGraph(graph)).toMatchObject({ ok: true });
  });

  it("reports mapped and uncovered requirements and milestone outcomes", () => {
    const graph = compileSpec("guide", "Write and review", spec);
    expect(specCoverage(spec, graph)).toEqual([
      { requirement: "R1", tasks: ["T1"], nodes: ["t1"], result: "pending" },
      { requirement: "R2", tasks: ["T2"], nodes: ["t2"], result: "pending" },
    ]);
    expect(specCoverage(spec, graph, [], true)[1]?.result).toBe("fail");
    expect(specCoverage(spec, { ...graph, nodes: [] })[0]).toMatchObject({ nodes: [], result: "uncovered" });
    expect(specCoverage(spec, graph, ["R1"])[0]?.result).toBe("pass");
  });

  it("parses each requirement status independently on a shared line", () => {
    expect(parseRequirementResults("R1: FAIL, R2: PASS")).toEqual({ passed: ["R2"], evaluated: true });
    expect(parseRequirementResults("R1: PASS; R2: PASS")).toEqual({ passed: ["R1", "R2"], evaluated: true });
  });

  it("uses the applied graph for live coverage and the proposal graph before a run", () => {
    const applied = compileSpec("guide", "Write and review", spec);
    const proposed = { ...applied, nodes: [] };
    expect(specCoverageGraph(applied, proposed, true)).toBe(applied);
    expect(specCoverageGraph(applied, proposed, false)).toBe(proposed);
  });
});
