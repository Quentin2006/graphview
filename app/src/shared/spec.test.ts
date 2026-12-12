import { describe, expect, it } from "vitest";
import { compileSpec, specCoverage, validateSpec, type ProjectSpec } from "./spec.ts";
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

  it("compiles stable task-linked nodes and dependencies into a graph", () => {
    const graph = compileSpec("guide", "Write and review", spec);
    expect(graph).toMatchObject({
      nodes: [{ id: "t1", taskIds: ["T1"] }, { id: "t2", taskIds: ["T2"] }, { id: "spec-coverage", kind: "milestone" }],
      edges: [{ from: "t1", to: "t2" }, { from: "t2", to: "spec-coverage" }],
    });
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
});
