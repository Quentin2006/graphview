import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { analyzeWorkspaces, backEdges, conditionOf, covers, effectiveEgress, effectiveIsolation, loadGraph, loopBody, mountProblem, nodeKind, normalizeEgressHost, overlaps, routeEdges, SUBGRAPH_MAX_BYTES, validateGraph, validatePart } from "./validate.ts";
import type { Egress, Graph, GraphEdge, GraphNode, NodeMount } from "./types.ts";
import { RUN_SETTINGS_KEYS } from "./settings.ts";

const node = (id: string, input: string[], output: string[]): GraphNode => ({
  id, title: id, prompt: "p", input: { files: input }, output: { files: output, summary: true },
});
const base = (nodes: GraphNode[], edges: [string, string][]): Graph => ({
  name: "t", goal: "g", version: 1,  nodes,
  edges: edges.map(([from, to]) => ({ from, to, label: "x" })),
});
const errs = (g: unknown) => {
  const r = validateGraph(g);
  return r.ok ? [] : r.errors;
};

describe("validateGraph", () => {
  it("accepts a valid chain", () => {
    const g = base([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [["a", "b"]]);
    expect(validateGraph(g).ok).toBe(true);
  });

  it("accepts the shipped fixtures", () => {
    for (const n of ["recipe-app-v1", "add-dark-mode"]) {
      const g = JSON.parse(readFileSync(new URL(`../../fixtures/recipe-app/.graph/${n}/graph.json`, import.meta.url), "utf8"));
      expect(errs(g)).toEqual([]);
    }
  });

  it("rejects cycles", () => {
    const g = base(
      [node("a", ["c.md"], ["a.md"]), node("b", ["a.md"], ["b.md"]), node("c", ["b.md"], ["c.md"])],
      [["a", "b"], ["b", "c"], ["c", "a"]],
    );
    expect(errs(g).join("\n")).toMatch(/cycle/);
  });

  it("rejects an input no upstream node produces", () => {
    const g = base([node("a", [], ["a.md"]), node("b", ["missing.md"], ["b.md"])], [["a", "b"]]);
    expect(errs(g)).toEqual(['node "b": input "missing.md" is not produced by any upstream node; remove it if it is an existing repo file (no declaration needed), or add an edge from a node that produces it']);
  });

  it("rejects an input produced only by a non-upstream node", () => {
    const g = base([node("a", [], ["a.md"]), node("b", [], ["b.md"]), node("c", ["b.md"], ["c.md"])], [["a", "c"]]);
    expect(errs(g).join("\n")).toMatch(/input "b.md" is not produced/);
  });

  it("accepts inputs covered by an upstream glob, transitively", () => {
    const g = base(
      [node("a", [], ["src/**"]), node("b", ["src/x.ts"], ["b.md"]), node("c", ["src/x.ts"], ["c.md"])],
      [["a", "b"], ["b", "c"]],
    );
    expect(errs(g)).toEqual([]);
  });

  it("rejects overlapping outputs between parallel nodes", () => {
    const g = base(
      [node("a", [], ["a.md"]), node("b", ["a.md"], ["src/**"]), node("c", ["a.md"], ["src/x.ts"])],
      [["a", "b"], ["a", "c"]],
    );
    expect(errs(g).join("\n")).toMatch(/"b" and "c" can run in parallel/);
  });

  it("allows overlapping outputs when one node is downstream of the other", () => {
    const g = base([node("a", [], ["src/**"]), node("b", ["src/**"], ["src/x.ts"])], [["a", "b"]]);
    expect(errs(g)).toEqual([]);
  });

  it("rejects dangling edge ids", () => {
    const g = base([node("a", [], ["a.md"])], [["a", "ghost"]]);
    expect(errs(g).join("\n")).toMatch(/unknown node "ghost"/);
  });

  it("rejects bad shape and duplicate ids", () => {
    expect(errs({}).length).toBeGreaterThan(0);
    expect(errs(null)).toEqual(["graph must be an object"]);
    const g = base([node("a", [], ["a.md"]), node("a", [], ["b.md"])], []);
    expect(errs(g).join("\n")).toMatch(/duplicate node id/);
  });

  it("rejects node ids that are unsafe as git refs and worktree folders", () => {
    for (const id of ["a..b", "a/b", "a~b", "a^b", "a b"]) {
      const got = errs(base([node(id, [], ["a.md"])], [])).join("\n");
      expect(got, `id ${JSON.stringify(id)}`).toMatch(/node id must/);
    }
  });
});

describe("glob coverage (P1.1)", () => {
  it("handles ** correctly", () => {
    expect(covers("src/**/*.ts", "src/a.ts")).toBe(true);
    expect(covers("src/**/*.ts", "src/x/y/a.ts")).toBe(true);
    expect(covers("**/*.ts", "a.ts")).toBe(true);
    expect(covers("src/**/*.ts", "src/a.js")).toBe(false);
    expect(covers("src/*.ts", "src/x/a.ts")).toBe(false);
  });
  it("normalizes ./ and duplicate slashes", () => {
    expect(covers("./src//api/**", "src/api/a.ts")).toBe(true);
    expect(covers("src/api/**", "./src/api//a.ts")).toBe(true);
  });
  it("lets an upstream glob produce an input through the validator", () => {
    const g = base([node("a", [], ["src/**/*.ts"]), node("b", ["src/a.ts", "./src/b/c.ts"], ["b.md"])], [["a", "b"]]);
    expect(errs(g)).toEqual([]);
  });
});

describe("glob overlap (P1.2)", () => {
  it("detects overlaps that must not be missed", () => {
    expect(overlaps("out/*.json", "out/r*")).toBe(true);
    expect(overlaps("src/**/x.ts", "src/x.ts")).toBe(true);
    expect(overlaps("./out/a.md", "out/a.md")).toBe(true);
    expect(overlaps("**/*.ts", "src/*.ts")).toBe(true);
  });
  it("still passes provably disjoint outputs", () => {
    expect(overlaps("src/api/**", "src/pages/**")).toBe(false);
    expect(overlaps("tests/api/**", "tests/e2e/**")).toBe(false);
    expect(overlaps("a.md", "b.md")).toBe(false);
    expect(overlaps("out/*.json", "out/*.md")).toBe(false);
    expect(overlaps("src/**/*.ts", "src/**/*.css")).toBe(false);
  });
  it("reports parallel overlaps with advice, and accepts disjoint ones", () => {
    const mk = (x: string, y: string) =>
      base([node("a", [], ["a.md"]), node("b", ["a.md"], [x]), node("c", ["a.md"], [y])], [["a", "b"], ["a", "c"]]);
    expect(errs(mk("out/*.json", "out/r*")).join("\n")).toMatch(/more specific/);
    expect(errs(mk("./out/a.md", "out/a.md")).length).toBe(1);
    expect(errs(mk("src/**/x.ts", "src/x.ts")).length).toBe(1);
    expect(errs(mk("src/api/**", "src/pages/**"))).toEqual([]);
    expect(errs(mk("tests/api/**", "tests/e2e/**"))).toEqual([]);
  });
});

describe("path safety (P1.4)", () => {
  const withOut = (files: string[], input: string[] = []) => base([node("a", input, files)], []);
  it("rejects absolute, .., empty paths", () => {
    expect(errs(withOut(["/etc/passwd"])).join()).toMatch(/absolute/);
    expect(errs(withOut(["src/../../x"])).join()).toMatch(/\.\./);
    expect(errs(withOut([".."])).join()).toMatch(/\.\./);
    expect(errs(withOut([""])).length).toBeGreaterThan(0);
    expect(errs(withOut(["C:\\x"])).join()).toMatch(/absolute/);
    expect(errs(withOut(["ok.md"], ["/abs"])).join()).toMatch(/absolute/);
    expect(errs(withOut(["ok.md"], ["../x"])).join()).toMatch(/\.\./);
  });
  it("requires at least one output file", () => {
    expect(errs(withOut([])).join()).toMatch(/at least one output/);
  });
  it("still accepts dotted names", () => {
    expect(errs(withOut([".github/x.yml", "a..b.md"]))).toEqual([]);
  });
});

describe("covers() is sound for glob inputs (P1)", () => {
  it("does not let * match the text of **", () => {
    expect(covers("src/*", "src/**")).toBe(false);
    expect(covers("?/**", "*/**/*.ts")).toBe(false);
    expect(covers("src/**/*.ts", "src/**")).toBe(false);
    expect(covers("src/*.ts", "src/**/*.ts")).toBe(false);
  });
  it("accepts exact (normalized) equality and X/** over anything under X", () => {
    expect(covers("src/**", "./src//**")).toBe(true);
    expect(covers("src/**", "src/api/**/*.ts")).toBe(true);
    expect(covers("src/**", "src/*.ts")).toBe(true);
    expect(covers("**", "src/*.ts")).toBe(true);
    expect(covers("src/api/**", "src/**")).toBe(false);
    expect(covers("src/**", "srcx/**")).toBe(false);
  });
  it("is enforced by the validator", () => {
    const g = base([node("a", [], ["src/*"]), node("b", ["src/**"], ["b.md"])], [["a", "b"]]);
    expect(errs(g).join()).toMatch(/input "src\/\*\*" is not produced/);
  });
});

describe("more path and overlap checks (P2)", () => {
  const withOut = (files: string[], input: string[] = []) => base([node("a", input, files)], []);
  it("rejects root and negation outputs, negation inputs", () => {
    expect(errs(withOut(["."])).join()).toMatch(/project root/);
    expect(errs(withOut(["./"])).join()).toMatch(/project root/);
    expect(errs(withOut(["!x.md"])).join()).toMatch(/negation/);
    expect(errs(withOut(["ok.md"], ["!x"])).join()).toMatch(/negation/);
  });
  it("treats case variants as overlapping, but coverage stays case-sensitive", () => {
    expect(overlaps("out/*.JSON", "out/*.json")).toBe(true);
    expect(overlaps("Out/A.md", "out/a.md")).toBe(true);
    expect(covers("out/*.json", "out/a.JSON")).toBe(false);
  });
});

// ---- node kinds and fork edges ------------------------------------------
const withKind = (n: GraphNode, patch: Partial<GraphNode>): GraphNode => ({ ...n, ...patch });
const fork = (from: string, to: string) => ({ from, to, label: "branch", fork: true });
const ed = (from: string, to: string) => ({ from, to, label: "x" });
const joinN = (id: string, input: string[], join: { mode: "merge-all" | "pick-one"; pickBy?: "agent" | "user"; criteria?: string }, output: string[] = []): GraphNode => ({
  id, title: id, prompt: "", input: { files: input }, output: { files: output, summary: true }, kind: "join", join,
});
const mileN = (id: string, input: string[], outputs: string[] = []): GraphNode => ({
  id, title: id, prompt: "", input: { files: input }, output: { files: outputs, summary: true }, kind: "milestone",
});
/** Two-branch fork: a -> b1, a -> b2 -> join j. */
const fork2 = (extraNodes: GraphNode[] = [], extraEdges: { from: string; to: string; label: string; fork?: boolean }[] = [], j: GraphNode = joinN("j", ["b1.md", "b2.md"], { mode: "merge-all" })): Graph => ({
  name: "t", goal: "g", version: 1, 
  nodes: [node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]), j, ...extraNodes],
  edges: [fork("a", "b1"), fork("a", "b2"), ed("b1", "j"), ed("b2", "j"), ...extraEdges],
});

describe("node kinds and fork edges", () => {
  it("accepts old graphs unchanged (no kind, no fork)", () => {
    expect(errs(base([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [["a", "b"]]))).toEqual([]);
  });

  it("accepts a 2-branch fork with merge-all", () => {
    expect(errs(fork2())).toEqual([]);
  });

  it("accepts a 3-branch best-of-N with pick-one", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, 
      nodes: [
        node("a", [], ["a.md"]), node("b1", ["a.md"], ["x.md"]), node("b2", ["a.md"], ["x.md"]), node("b3", ["a.md"], ["x.md"]),
        joinN("j", ["x.md"], { mode: "pick-one", pickBy: "agent", criteria: "prefer the shortest" }),
      ],
      edges: [fork("a", "b1"), fork("a", "b2"), fork("a", "b3"), ed("b1", "j"), ed("b2", "j"), ed("b3", "j")],
    };
    expect(errs(g)).toEqual([]);
  });

  it("accepts pick-one with user picker", () => {
    expect(errs(fork2([], [], joinN("j", ["b1.md", "b2.md"], { mode: "pick-one", pickBy: "user" })))).toEqual([]);
  });

  it("accepts a nested fork, joined inside the outer branch before the outer join", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, 
      nodes: [
        node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
        node("c1", ["b1.md"], ["c1.md"]), node("c2", ["b1.md"], ["c2.md"]),
        joinN("inner", ["c1.md", "c2.md"], { mode: "merge-all" }),
        joinN("outer", ["b1.md", "b2.md"], { mode: "merge-all" }),
      ],
      edges: [fork("a", "b1"), fork("a", "b2"), fork("b1", "c1"), fork("b1", "c2"), ed("c1", "inner"), ed("c2", "inner"), ed("inner", "outer"), ed("b2", "outer")],
    };
    expect(errs(g)).toEqual([]);
  });

  it("accepts a milestone after a join", () => {
    const g = fork2([mileN("m", ["b1.md"])]);
    g.nodes[3]!.output.files = ["merged.md"];
    g.nodes[4]!.input.files = ["merged.md"];
    g.edges.push(ed("j", "m"));
    expect(errs(g)).toEqual([]);
  });

  it("accepts overlapping outputs across sibling branches", () => {
    const g = fork2();
    g.nodes[1]!.output.files = ["shared/**"];
    g.nodes[2]!.output.files = ["shared/x.ts"];
    g.nodes[3]!.input.files = ["shared/x.ts"];
    expect(errs(g)).toEqual([]);
  });

  it("rejects a fork group with only one fork edge", () => {
    const g = fork2();
    g.edges = [fork("a", "b1"), ed("b1", "j")];
    g.nodes = g.nodes.filter((n) => n.id !== "b2");
    g.nodes[2]!.input.files = ["b1.md"];
    expect(errs(g).join("\n")).toMatch(/needs at least 2 fork edges/);
  });

  it("rejects a branch root with two incoming edges", () => {
    const g = fork2();
    g.edges.push(ed("b2", "b1"));
    expect(errs(g).join("\n")).toMatch(/must have exactly one incoming edge/);
  });

  it("rejects a fork edge targeting a join or milestone", () => {
    const g = fork2();
    g.edges[1] = fork("a", "j");
    expect(errs(g).join("\n")).toMatch(/may not target a join node/);
    const h = fork2([mileN("m", ["a.md"])]);
    h.edges[1] = fork("a", "m");
    expect(errs(h).join("\n")).toMatch(/may not target a milestone node/);
  });

  it("rejects mixing workspaces without a join", () => {
    const g = fork2([node("c", ["b1.md", "b2.md"], ["c.md"])], [ed("b1", "c"), ed("b2", "c")]);
    expect(errs(g).join("\n")).toMatch(/takes inputs from different workspaces/);
  });

  it("rejects a join over two different fork groups", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, 
      nodes: [
        node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
        node("c", [], ["c.md"]), node("d1", ["c.md"], ["d1.md"]), node("d2", ["c.md"], ["d2.md"]),
        joinN("j", ["b1.md", "b2.md", "d1.md", "d2.md"], { mode: "merge-all" }),
      ],
      edges: [fork("a", "b1"), fork("a", "b2"), fork("c", "d1"), fork("c", "d2"), ed("b1", "j"), ed("b2", "j"), ed("d1", "j"), ed("d2", "j")],
    };
    expect(errs(g).join("\n")).toMatch(/different fork groups/);
  });

  it("rejects a missing branch into a join", () => {
    const g = fork2();
    g.edges = g.edges.filter((e) => !(e.from === "b2" && e.to === "j"));
    g.nodes[3]!.input.files = ["b1.md"];
    expect(errs(g).join("\n")).toMatch(/does not feed join/);
  });

  it("rejects two joins for one group", () => {
    const g = fork2([joinN("j2", ["b1.md", "b2.md"], { mode: "merge-all" })], [ed("b1", "j2"), ed("b2", "j2")]);
    expect(errs(g).join("\n")).toMatch(/more than one join/);
  });

  it("rejects a dangling branch node not feeding the join", () => {
    const g = fork2([node("b3", ["b1.md"], ["b3.md"])], [ed("b1", "b3")]);
    expect(errs(g).join("\n")).toMatch(/not an ancestor of join/);
  });

  it("rejects a join whose parents are not branch roots", () => {
    const g = base([node("a", [], ["a.md"]), joinN("j", ["a.md"], { mode: "merge-all" })], [["a", "j"]]);
    expect(errs(g).join("\n")).toMatch(/not in a branch of a fork group/);
  });

  it("rejects a fork group with no join", () => {
    const g = base([node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"])], []);
    g.edges = [fork("a", "b1"), fork("a", "b2")];
    expect(errs(g).join("\n")).toMatch(/has no join; every fork group needs exactly one join; add a join node fed by every branch end/);
  });

  it("rejects a milestone in a branch", () => {
    const g = fork2([mileN("m", ["b1.md"])], [ed("b1", "m")]);
    const got = errs(g).join("\n");
    expect(got).toMatch(/not an ancestor of join|milestone must be in workspace "main"|can run in parallel/);
  });

  it("permits a milestone check but rejects its outputs", () => {
    const g = base([withKind(node("m", [], []), { kind: "milestone" })], []);
    g.nodes[0]!.output.check = "echo x";
    expect(errs(g)).toEqual([]);
    const h = base([withKind(node("m", [], ["m.md"]), { kind: "milestone" })], []);
    expect(errs(h).join("\n")).toMatch(/milestone output.files must be \[\]/);
  });

  it("rejects the removed command kind and every removed node field in new proposals", () => {
    const g = base([withKind(node("c", [], []), { kind: "command" } as any)], []);
    expect(errs(g).join("\n")).toMatch(/kind must be one of "agent", "condition", "join", "milestone", "fanout", "subgraph" \(command nodes were removed\)/);
    for (const [field, value] of [["command", "echo x"], ["timeoutSec", 5], ["maxAttempts", 2], ["review", false], ["milestone", {}], ["milestone", { approve: true }]] as const) {
      const n = withKind(node("n", [], ["n.md"]), { [field]: value } as any);
      expect(errs(base([n], [])).join("\n"), field).toMatch(new RegExp(`"${field}" was removed`));
    }
    const m = withKind(node("m", [], []), { kind: "milestone", milestone: { scope: "graph" } } as any);
    expect(errs(base([m], [])).join("\n")).toMatch(/"milestone" was removed/);
    expect(errs({ ...base([node("a", [], ["a.md"])], []), parallelCap: 2 }).join("\n")).toMatch(/parallelCap was removed/);
  });

  it("rejects every global Run setting on a graph and on a node", () => {
    for (const k of [...RUN_SETTINGS_KEYS, "resumeDelays"]) {
      const onGraph = { ...base([node("a", [], ["a.md"])], []), [k]: 1 };
      // parallelCap already has its own removal error on a graph; every other key must hit the run-setting error.
      expect(errs(onGraph).join("\n"), `graph.${k}`).toMatch(k === "parallelCap" ? /parallelCap was removed/ : /is a global Run setting/);
      const onNode = base([withKind(node("a", [], ["a.md"]), { [k]: 1 } as any)], []);
      // maxAttempts already has its own removal error on a node.
      expect(errs(onNode).join("\n"), `node.${k}`).toMatch(k === "maxAttempts" ? /"maxAttempts" was removed/ : /is a global Run setting/);
    }
    // the aliases/keys that used to be accepted keep a clean graph valid
    expect(errs(base([node("a", [], ["a.md"])], []))).toEqual([]);
  });

  it("enforces pick-one pickBy and agent criteria", () => {
    const noPick = fork2([], [], joinN("j", ["b1.md", "b2.md"], { mode: "pick-one" }));
    expect(errs(noPick).join("\n")).toMatch(/pickBy is required/);
    const noCriteria = fork2([], [], joinN("j", ["b1.md", "b2.md"], { mode: "pick-one", pickBy: "agent" }));
    expect(errs(noCriteria).join("\n")).toMatch(/criteria is required/);
    const forbidden = fork2([], [], joinN("j", ["b1.md", "b2.md"], { mode: "merge-all", pickBy: "user" }));
    expect(errs(forbidden).join("\n")).toMatch(/pickBy is forbidden/);
  });

  it("rejects kind-specific fields on the wrong kinds", () => {
    const cases: Array<[string, Partial<GraphNode>, RegExp]> = [
      ["agent", { join: { mode: "merge-all" } }, /"join" is only allowed on join nodes/],
      ["agent", { condition: { routes: [] } } as any, /"condition" is only allowed on condition nodes/],
      ["milestone", { model: "m" }, /model is not allowed on milestone/],
      ["join", { condition: { routes: [] }, join: { mode: "merge-all" } } as any, /"condition" is only allowed on condition nodes/],
    ];
    for (const [kind, patch, re] of cases) {
      const n = withKind(node("n", [], ["n.md"]), { kind: kind as GraphNode["kind"], ...patch });
      if (kind === "milestone") n.output.files = [];
      const got = errs(base([n], [])).join("\n");
      expect(got, JSON.stringify([kind, patch])).toMatch(re);
    }
  });

  it("rejects overlap between a branch node and an outside parallel node", () => {
    const g = fork2([node("outside", [], ["shared/x.ts"])]);
    g.nodes[1]!.output.files = ["shared/**"];
    expect(errs(g).join("\n")).toMatch(/"b1" and "outside" can run in parallel/);
  });

  it("allows overlap between nested branches of one group at any depth", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, 
      nodes: [
        node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
        node("c1", ["b1.md"], ["deep/x.ts"]), node("c2", ["b1.md"], ["deep/x.ts"]),
        joinN("inner", ["deep/x.ts"], { mode: "merge-all" }),
        joinN("outer", ["b1.md", "b2.md"], { mode: "merge-all" }),
      ],
      edges: [fork("a", "b1"), fork("a", "b2"), fork("b1", "c1"), fork("b1", "c2"), ed("c1", "inner"), ed("c2", "inner"), ed("inner", "outer"), ed("b2", "outer")],
    };
    expect(errs(g)).toEqual([]);
  });

  it("rejects overlap between a nested branch node and an outside parallel node", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, 
      nodes: [
        node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
        node("c1", ["b1.md"], ["deep/**"]), node("c2", ["b1.md"], ["c2.md"]),
        joinN("inner", ["deep/x.ts", "c2.md"], { mode: "merge-all" }),
        joinN("outer", ["b1.md", "b2.md"], { mode: "merge-all" }),
        node("outside", [], ["deep/x.ts"]),
      ],
      edges: [fork("a", "b1"), fork("a", "b2"), fork("b1", "c1"), fork("b1", "c2"), ed("c1", "inner"), ed("c2", "inner"), ed("inner", "outer"), ed("b2", "outer")],
    };
    expect(errs(g).join("\n")).toMatch(/"c1" and "outside" can run in parallel/);
  });

  it("allows a join with outputs consumed after it", () => {
    const g = fork2([node("after", ["j.md"], ["after.md"]), node("cmd", ["j.md"], ["report.txt"])]);
    g.nodes[3]!.output.files = ["j.md"];
    g.edges.push(ed("j", "after"), ed("j", "cmd"));
    expect(errs(g)).toEqual([]);
  });
});

describe("nodeKind and analyzeWorkspaces", () => {
  it("nodeKind defaults to agent", () => {
    expect(nodeKind(node("a", [], ["a.md"]))).toBe("agent");
    expect(nodeKind(mileN("m", []))).toBe("milestone");
  });

  it("analyzeWorkspaces reports main, branch workspaces, groups and members", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, 
      nodes: [
        node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
        node("c1", ["b1.md"], ["c1.md"]), node("c2", ["b1.md"], ["c2.md"]),
        joinN("inner", ["c1.md", "c2.md"], { mode: "merge-all" }, ["inner.md"]),
        joinN("outer", ["b1.md", "b2.md"], { mode: "merge-all" }, ["outer.md"]),
        mileN("m", ["outer.md"]),
      ],
      edges: [fork("a", "b1"), fork("a", "b2"), fork("b1", "c1"), fork("b1", "c2"), ed("c1", "inner"), ed("c2", "inner"), ed("inner", "outer"), ed("b2", "outer"), ed("outer", "m")],
    };
    expect(validateGraph(g).ok).toBe(true);
    const a = analyzeWorkspaces(g);
    expect(a.workspaceOf.a).toBe("main");
    expect(a.workspaceOf.b1).toBe("a/b1");
    expect(a.workspaceOf.b2).toBe("a/b2");
    expect(a.workspaceOf.c1).toBe("a/b1/c1");
    expect(a.workspaceOf.inner).toBe("a/b1");
    expect(a.workspaceOf.outer).toBe("main");
    expect(a.workspaceOf.m).toBe("main");
    expect(a.groups).toEqual([
      { source: "a", parentWorkspace: "main", join: "outer", branches: [
        { root: "b1", workspace: "a/b1", nodes: ["b1", "c1", "c2", "inner"] },
        { root: "b2", workspace: "a/b2", nodes: ["b2"] },
      ] },
      { source: "b1", parentWorkspace: "a/b1", join: "inner", branches: [
        { root: "c1", workspace: "a/b1/c1", nodes: ["c1"] },
        { root: "c2", workspace: "a/b1/c2", nodes: ["c2"] },
      ] },
    ]);
  });
});

// ---- spec audit: every node/edge rule (run 1) ----------------------------
const mkEdge = (from: string, to: string, fork = false) => ({ from, to, label: "x", fork });
const mkGraph = (nodes: GraphNode[], edges: Array<{ from: string; to: string; label: string; fork?: boolean }>): Graph => ({
  name: "t", goal: "g", version: 1,  nodes, edges,
});
const mkJoin = (id: string, input: string[], join: any = { mode: "merge-all" }, output: string[] = []): GraphNode =>
  ({ ...node(id, input, output), prompt: "", kind: "join", join } as GraphNode);
const mkMile = (id: string, input: string[] = []): GraphNode =>
  ({ ...node(id, input, []), prompt: "", kind: "milestone" } as GraphNode);
/** a forks into b1/b2, both join at j. */
const mkFork2 = (
  join: GraphNode = mkJoin("j", ["b1.md", "b2.md"]),
  extraNodes: GraphNode[] = [],
  extraEdges: Array<{ from: string; to: string; label: string; fork?: boolean }> = [],
): Graph => mkGraph(
  [node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]), join, ...extraNodes],
  [mkEdge("a", "b1", true), mkEdge("a", "b2", true), mkEdge("b1", "j"), mkEdge("b2", "j"), ...extraEdges],
);
/** Nested fork with inner join before outer join. */
const mkNested = (extraNodes: GraphNode[] = [], extraEdges: any[] = [], outerInput = ["b1.md", "b2.md"]): Graph => mkGraph([
  node("a", [], ["a.md"]),
  node("b1", ["a.md"], ["b1.md"]),
  node("b2", ["a.md"], ["b2.md"]),
  node("c1", ["b1.md"], ["c1.md"]),
  node("c2", ["b1.md"], ["c2.md"]),
  mkJoin("inner", ["c1.md", "c2.md"]),
  mkJoin("outer", outerInput),
  ...extraNodes,
], [
  mkEdge("a", "b1", true), mkEdge("a", "b2", true),
  mkEdge("b1", "c1", true), mkEdge("b1", "c2", true),
  mkEdge("c1", "inner"), mkEdge("c2", "inner"), mkEdge("inner", "outer"), mkEdge("b2", "outer"),
  ...extraEdges,
]);

describe("spec audit — graph shape", () => {
  it("rejects duplicate node ids by name", () => {
    expect(errs(mkGraph([node("dup", [], ["a.md"]), node("dup", [], ["b.md"])], [])).join("\n")).toMatch(/duplicate node id "dup"/);
  });
  it("rejects edges to/from unknown nodes by name", () => {
    expect(errs(mkGraph([node("a", [], ["a.md"])], [mkEdge("a", "ghost")])).join("\n")).toMatch(/unknown node "ghost"/);
    expect(errs(mkGraph([node("a", [], ["a.md"])], [mkEdge("ghost", "a")])).join("\n")).toMatch(/unknown node "ghost"/);
  });
  it("rejects a self-loop by node name", () => {
    expect(errs(mkGraph([node("a", [], ["a.md"])], [mkEdge("a", "a")])).join("\n")).toMatch(/edge a → a: a node cannot depend on itself/);
  });
  it("rejects two-node and longer cycles", () => {
    const two = mkGraph([node("a", ["b.md"], ["a.md"]), node("b", ["a.md"], ["b.md"])], [mkEdge("a", "b"), mkEdge("b", "a")]);
    expect(errs(two).join("\n")).toMatch(/cycle detected among: a, b/);
    const three = mkGraph(
      [node("a", ["c.md"], ["a.md"]), node("b", ["a.md"], ["b.md"]), node("c", ["b.md"], ["c.md"])],
      [mkEdge("a", "b"), mkEdge("b", "c"), mkEdge("c", "a")],
    );
    expect(errs(three).join("\n")).toMatch(/cycle detected among: a, b, c/);
  });
  it("rejects a cycle through a fork edge and through a join", () => {
    const viaFork = mkGraph(
      [node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]), mkJoin("j", ["b1.md", "b2.md"])],
      [mkEdge("a", "b1", true), mkEdge("a", "b2", true), mkEdge("b1", "j"), mkEdge("b2", "j"), mkEdge("j", "a")],
    );
    expect(errs(viaFork).join("\n")).toMatch(/cycle detected among: a, b1, b2, j/);
    const viaJoin = mkFork2(mkJoin("j", ["b1.md", "b2.md"]), [node("x", ["b1.md"], ["x.md"])], [mkEdge("j", "a")]);
    // j -> a already closes the cycle; the extra x -> j also makes j a join parent chain member
    expect(errs(viaJoin).join("\n")).toMatch(/cycle detected/);
  });
  it("rejects duplicate edges, including a normal and fork edge between the same pair", () => {
    const dup = mkGraph([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [mkEdge("a", "b"), mkEdge("a", "b")]);
    expect(errs(dup).join("\n")).toMatch(/duplicate edge a → b/);
    const g = mkFork2();
    g.edges.push(mkEdge("a", "b1"));
    const got = errs(g).join("\n");
    expect(got).toMatch(/duplicate edge a → b1/);
    const dups = mkFork2();
    dups.edges.push(mkEdge("a", "b2", true));
    expect(errs(dups).join("\n")).toMatch(/duplicate edge a → b2/);
  });
  it("accepts an empty graph", () => {
    expect(errs(mkGraph([], []))).toEqual([]);
  });
  it("rejects an invalid graph name by naming the field", () => {
    const g = mkGraph([node("a", [], ["a.md"])], []);
    g.name = "bad name!";
    expect(errs(g).join("\n")).toMatch(/name must be a simple identifier/);
  });
});

describe("spec audit — forks", () => {
  it("rejects one fork edge, accepts two and three", () => {
    const one = mkGraph(
      [node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), mkJoin("j", ["b1.md"])],
      [mkEdge("a", "b1", true), mkEdge("b1", "j")],
    );
    expect(errs(one).join("\n")).toMatch(/needs at least 2 fork edges/);
    expect(errs(mkFork2())).toEqual([]);
    const three = mkFork2(mkJoin("j", ["x.md"], { mode: "pick-one", pickBy: "agent", criteria: "shortest" }));
    three.nodes[1]!.output.files = ["x.md"];
    three.nodes[2]!.output.files = ["x.md"];
    expect(errs(three)).toEqual([]);
  });
  it("rejects a branch root with a second incoming normal edge", () => {
    const g = mkFork2();
    g.edges.push(mkEdge("b2", "b1"));
    expect(errs(g).join("\n")).toMatch(/node "b1" is a branch root.*exactly one incoming edge/);
  });
  it("rejects branch roots that are joins or milestones", () => {
    const j = mkGraph(
      [node("a", [], ["a.md"]), mkJoin("j1", ["a.md"]), node("b2", ["a.md"], ["b2.md"]), mkJoin("j", ["b2.md"])],
      [mkEdge("a", "j1", true), mkEdge("a", "b2", true), mkEdge("j1", "j"), mkEdge("b2", "j")],
    );
    expect(errs(j).join("\n")).toMatch(/may not target a join node/);
    const m = mkFork2(undefined as any, [mkMile("m", ["a.md"])], [mkEdge("a", "m", true)]);
    expect(errs(m).join("\n")).toMatch(/may not target a milestone node/);
  });
  it("accepts a fork whose source is itself a branch root (nested groups)", () => {
    expect(errs(mkNested())).toEqual([]);
  });
  it("rejects a branch node fed by a node from a sibling branch", () => {
    const g = mkFork2(mkJoin("j", ["b1.md", "b2.md", "b2x.md"]), [node("b2x", ["b1.md"], ["b2x.md"])], [mkEdge("b2", "b2x"), mkEdge("b2x", "j"), mkEdge("b1", "b2x")]);
    expect(errs(g).join("\n")).toMatch(/node "b2x" takes inputs from different workspaces/);
  });
  it("rejects a node outside the group consuming branch files without a join", () => {
    const g = mkFork2(mkJoin("j", ["b1.md", "b2.md"]), [node("out", ["b1.md"], ["out.md"])], [mkEdge("b1", "out")]);
    expect(errs(g).join("\n")).toMatch(/node "out" is inside branch.*not an ancestor of join|node "out" takes inputs from different workspaces/);
  });
  it("rejects a dangling branch node that does not reach the join", () => {
    const g = mkFork2(undefined, [node("b3", ["b1.md"], ["b3.md"])], [mkEdge("b1", "b3")]);
    expect(errs(g).join("\n")).toMatch(/node "b3".*not an ancestor of join "j"/);
  });
});

describe("spec audit — joins", () => {
  it("rejects a join missing one branch", () => {
    const g = mkGraph(
      [node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]), mkJoin("j", ["b1.md"])],
      [mkEdge("a", "b1", true), mkEdge("a", "b2", true), mkEdge("b1", "j")],
    );
    expect(errs(g).join("\n")).toMatch(/branch "b2" does not feed join "j"/);
  });
  it("rejects an extra join parent from main", () => {
    const g = mkFork2(undefined, [node("c", [], ["c.md"])], [mkEdge("c", "j")]);
    g.nodes[3]!.input.files = ["b1.md", "b2.md", "c.md"];
    expect(errs(g).join("\n")).toMatch(/node "j": parent "c" is not in a branch of a fork group/);
  });
  it("rejects two joins for one group", () => {
    const g = mkFork2(undefined as any, [mkJoin("j2", ["b1.md", "b2.md"])], [mkEdge("b1", "j2"), mkEdge("b2", "j2")]);
    expect(errs(g).join("\n")).toMatch(/more than one join/);
  });
  it("rejects a join over two different groups", () => {
    const g = mkGraph([
      node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
      node("c", [], ["c.md"]), node("d1", ["c.md"], ["d1.md"]), node("d2", ["c.md"], ["d2.md"]),
      mkJoin("j", ["b1.md", "b2.md", "d1.md", "d2.md"]),
    ], [mkEdge("a", "b1", true), mkEdge("a", "b2", true), mkEdge("c", "d1", true), mkEdge("c", "d2", true), mkEdge("b1", "j"), mkEdge("b2", "j"), mkEdge("d1", "j"), mkEdge("d2", "j")]);
    expect(errs(g).join("\n")).toMatch(/node "j" takes inputs from different fork groups/);
  });
  it("rejects an outer join over a nested group whose inner join is missing", () => {
    const g = mkGraph([
      node("a", [], ["a.md"]), node("b1", ["a.md"], ["b1.md"]), node("b2", ["a.md"], ["b2.md"]),
      node("c1", ["b1.md"], ["c1.md"]), node("c2", ["b1.md"], ["c2.md"]),
      mkJoin("outer", ["b1.md", "c1.md", "c2.md"]),
    ], [mkEdge("a", "b1", true), mkEdge("a", "b2", true), mkEdge("b1", "c1", true), mkEdge("b1", "c2", true), mkEdge("c1", "outer"), mkEdge("c2", "outer"), mkEdge("b2", "outer")]);
    expect(errs(g).join("\n")).toMatch(/a join's parents must all be branches of the same fork group|has no join/);
  });
  it("rejects a join with no fork group at all", () => {
    const g = mkGraph([node("a", [], ["a.md"]), mkJoin("j", ["a.md"])], [mkEdge("a", "j")]);
    expect(errs(g).join("\n")).toMatch(/node "j": parent "a" is not in a branch of a fork group/);
    const orphan = mkGraph([mkJoin("j", [])], []);
    expect(errs(orphan).join("\n")).toMatch(/node "j": a join must have parents/);
  });
});

describe("spec audit — overlap", () => {
  it("accepts sibling branches writing the same file", () => {
    const g = mkFork2(mkJoin("j", ["shared.md"]));
    g.nodes[1]!.output.files = ["shared.md"];
    g.nodes[2]!.output.files = ["shared.md"];
    expect(errs(g)).toEqual([]);
  });
  it("accepts cousins in nested groups writing the same file", () => {
    const g = mkNested(undefined, undefined, ["b1.md", "b2.md"]);
    g.nodes[5]!.input.files = ["shared.md"];
    g.nodes[3]!.output.files = ["shared.md"];
    g.nodes[4]!.output.files = ["shared.md"]; // c2
    expect(errs(g)).toEqual([]);
  });
  it("rejects a branch node and a parallel main-tree node writing the same file", () => {
    const g = mkFork2(undefined, [node("outside", [], ["b1.md"])]);
    expect(errs(g).join("\n")).toMatch(/nodes "b1" and "outside" can run in parallel/);
  });
  it("checks globs against literal paths in both directions", () => {
    const g = mkGraph([node("a", [], ["a.md"]), node("b", ["a.md"], ["src/**"]), node("c", ["a.md"], ["src/x.ts"])], [mkEdge("a", "b"), mkEdge("a", "c")]);
    expect(errs(g).join("\n")).toMatch(/nodes "b" and "c" can run in parallel but may both write/);
    const h = mkFork2(mkJoin("j", ["src/x.ts"]));
    h.nodes[1]!.output.files = ["src/x.ts"];
    h.nodes[2]!.output.files = ["src/**"];
    expect(errs(h)).toEqual([]);
  });
});

describe("spec audit — kinds and fields", () => {
  const solo = (n: GraphNode) => errs(mkGraph([n], [])).join("\n");
  it("rejects model on a milestone and a condition", () => {
    expect(solo({ ...mkMile("m"), model: "gpt" } as GraphNode)).toMatch(/model is not allowed on milestone nodes/);
  });
  it("enforces pick-one pickBy, merge-all forbids pickBy", () => {
    expect(errs(mkFork2(mkJoin("j", ["b1.md", "b2.md"], { mode: "pick-one" }))).join("\n")).toMatch(/node "j": join.pickBy is required/);
    expect(errs(mkFork2(mkJoin("j", ["b1.md", "b2.md"], { mode: "merge-all", pickBy: "user" }))).join("\n")).toMatch(/node "j": join.pickBy is forbidden/);
  });
  it("agent picker needs non-empty criteria; user picker may not set criteria", () => {
    for (const c of [undefined, ""]) {
      const j = mkJoin("j", ["b1.md", "b2.md"], { mode: "pick-one", pickBy: "agent", criteria: c });
      expect(errs(mkFork2(j)).join("\n")).toMatch(/node "j": join.criteria is required/);
    }
    expect(errs(mkFork2(mkJoin("j", ["b1.md", "b2.md"], { mode: "pick-one", pickBy: "agent", criteria: "best" })))).toEqual([]);
    expect(errs(mkFork2(mkJoin("j", ["b1.md", "b2.md"], { mode: "pick-one", pickBy: "user", criteria: "x" }))).join("\n")).toMatch(/node "j": join.criteria is only allowed when join.pickBy is "agent"/);
    expect(errs(mkFork2(mkJoin("j", ["b1.md", "b2.md"], { mode: "pick-one", pickBy: "user" })))).toEqual([]);
  });
  it("rejects milestone outputs and model and a milestone inside a branch", () => {
    const withOut = mkMile("m");
    withOut.output.files = ["m.md"];
    expect(solo(withOut)).toMatch(/milestone output.files must be \[\]/);
    expect(solo({ ...mkMile("m"), model: "gpt" } as GraphNode)).toMatch(/model is not allowed on milestone nodes/);
    const inside = mkFork2(undefined as any, [mkMile("m", ["b1.md"])], [mkEdge("b1", "m")]);
    expect(errs(inside).join("\n")).toMatch(/milestone must be in workspace "main"/);
  });
  it("rejects kind-specific fields on the wrong kind and unknown kinds", () => {
    const patches: Array<[Partial<GraphNode>, RegExp]> = [
      [{ join: { mode: "merge-all" } }, /"join" is only allowed on join nodes/],
    ];
    for (const [patch, re] of patches) {
      expect(solo({ ...node("n", [], ["n.md"]), ...patch } as GraphNode), JSON.stringify(patch)).toMatch(re);
    }
    expect(solo({ ...node("n", [], ["n.md"]), kind: "wizard" } as unknown as GraphNode)).toMatch(/kind must be one of "agent", "condition", "join", "milestone"/);
  });
});

describe("spec audit — paths", () => {
  it("rejects absolute paths, '..', '~', and leading '!' on inputs and outputs", () => {
    for (const p of ["/etc/passwd", "C:\\x", "~/x", "a/../b", "..", "!x"]) {
      const g = mkGraph([node("a", [p], ["a.md"])], []);
      expect(errs(g).join("\n"), `input ${p}`).toMatch(/absolute|\.\.|negation/);
      const h = mkGraph([node("a", [], [p])], []);
      expect(errs(h).join("\n"), `output ${p}`).toMatch(/absolute|\.\.|negation/);
    }
  });
  it("rejects inputs not produced upstream and glob inputs not covered by a narrower output", () => {
    const g = mkGraph([node("a", [], ["a.md"]), node("b", ["missing.md"], ["b.md"])], [mkEdge("a", "b")]);
    expect(errs(g).join("\n")).toMatch(/node "b": input "missing.md" is not produced by any upstream node/);
    const h = mkGraph([node("a", [], ["src/*.ts"]), node("b", ["src/**"], ["b.md"])], [mkEdge("a", "b")]);
    expect(errs(h).join("\n")).toMatch(/node "b": input "src\/\*\*" is not produced/);
  });
});

describe("node skills field", () => {
  const skillNode = (patch: Partial<GraphNode>): Graph => base([withKind(node("a", [], ["a.md"]), patch)], []);
  it("accepts distinct skill names on an agent or join node and keeps the field", () => {
    const a = validateGraph(skillNode({ skills: ["review", "code-style"] }));
    expect(a.ok).toBe(true);
    expect(a.ok && a.graph.nodes[0]!.skills).toEqual(["review", "code-style"]);
    const g = fork2();
    g.nodes[3] = withKind(g.nodes[3]!, { skills: ["review"] });
    const j = validateGraph(g);
    expect(j.ok).toBe(true);
    expect(j.ok && j.graph.nodes[3]!.skills).toEqual(["review"]);
  });
  it("rejects skills on milestone nodes", () => {
    expect(errs(skillNode({ kind: "milestone", skills: ["review"] })).join()).toMatch(/only allowed on agent and join nodes/);
  });
  it("rejects duplicates, bad slugs and more than 20 skills", () => {
    expect(errs(skillNode({ skills: ["review", "review"] })).join()).toMatch(/duplicates/);
    expect(errs(skillNode({ skills: ["Bad_Name"] })).join()).toMatch(/skill names/);
    expect(errs(skillNode({ skills: ["a".repeat(65)] })).join()).toMatch(/skill names/);
    expect(errs(skillNode({ skills: Array.from({ length: 21 }, (_, i) => `s-${i}`) })).join()).toMatch(/at most 20/);
  });
});

// ---- conditions ----------------------------------------------------------
const condN = (id: string, spec: any, input: string[] = []): GraphNode => ({
  id, title: id, prompt: "", input: { files: input }, output: { files: [], summary: true },
  kind: "condition", condition: spec,
} as GraphNode);
const route = (from: string, to: string, r: string): GraphEdge => ({ from, to, label: r, route: r });
const exampleA = (): Graph => mkGraph([
  node("test", [], ["report.txt"]),
  condN("check", { routes: [
    { name: "pass", description: "tests passed" },
    { name: "fail", description: "tests failed" },
  ], default: "fail" }),
  node("docs", [], ["docs.md"]),
  node("report", [], ["failure.md"]),
  node("final", ["docs.md", "failure.md"], ["final.md"]),
], [
  mkEdge("test", "check"),
  route("check", "docs", "pass"), route("check", "report", "fail"),
  mkEdge("docs", "final"), mkEdge("report", "final"),
]);
const exampleB = (): Graph => mkGraph([
  node("reviewer", [], ["review.md"]),
  condN("verdict", { routes: [
    { name: "approve", description: "the work is approved" },
    { name: "rework", description: "the work needs changes" },
  ], default: "rework" }),
  node("ship", [], ["ship.md"]),
  node("fix", [], ["fix.md"]),
  node("done", ["ship.md", "fix.md"], ["done.md"]),
], [
  mkEdge("reviewer", "verdict"),
  route("verdict", "ship", "approve"), route("verdict", "fix", "rework"),
  mkEdge("ship", "done"), mkEdge("fix", "done"),
]);

describe("condition nodes", () => {
  it("accepts example (a): agent -> condition -> two paths -> final agent", () => {
    expect(errs(exampleA())).toEqual([]);
  });
  it("accepts example (b): agent reviewer choosing approve/rework", () => {
    expect(errs(exampleB())).toEqual([]);
  });
  it("accepts a route with no edges and a condition with no children", () => {
    const g = exampleA();
    g.edges = g.edges.filter((e) => !(e.from === "check" && e.route === "fail"));
    g.nodes = g.nodes.filter((n) => n.id !== "report");
    g.edges = g.edges.filter((e) => e.from !== "report" && e.to !== "report");
    g.nodes.find((n) => n.id === "final")!.input.files = ["docs.md"];
    expect(errs(g)).toEqual([]);
    const h = exampleA();
    h.edges = h.edges.filter((e) => e.from !== "check" && !["docs", "report", "final"].includes(e.to));
    h.nodes = h.nodes.filter((n) => !["docs", "report", "final"].includes(n.id));
    expect(errs(h)).toEqual([]);
  });
  it("accepts several edges on one route, ordinary children of the parent, and empty input.files", () => {
    const g = exampleA();
    g.edges.push(route("check", "report", "fail"));
    expect(errs(g).join("\n")).toMatch(/duplicate edge/); // sanity: duplicates are still rejected
    const h = exampleA();
    h.nodes.push(node("always", ["report.txt"], ["always.md"]));
    h.edges.push(mkEdge("test", "always"));
    expect(errs(h)).toEqual([]);
    expect(h.nodes[1]!.input.files).toEqual([]);
  });
  it("requires an incoming agent or condition edge and accepts multiple inputs", () => {
    const none = exampleA();
    none.edges = none.edges.filter((e) => e.to !== "check");
    expect(errs(none).join("\n")).toMatch(/node "check": a condition needs an incoming edge/);
    const two = exampleA();
    two.edges.push(mkEdge("reviewer2", "check"));
    two.nodes.push(node("reviewer2", [], ["r.md"]));
    expect(errs(two)).toEqual([]);
  });
  it("accepts a condition parent but not a sole join or milestone parent", () => {
    const g = exampleB();
    g.nodes[0] = mkJoin("reviewer", [], { mode: "merge-all" });
    expect(errs(g).join("\n")).toMatch(/a condition needs an incoming edge/);
    const h = exampleB();
    h.nodes[0] = mkMile("reviewer");
    expect(errs(h).join("\n")).toMatch(/a condition needs an incoming edge/);
    const i = exampleB();
    i.nodes.splice(1, 0, { ...condN("upstream", { routes: [{ name: "a", description: "d" }, { name: "b", description: "d" }] }), model: "provider/model" });
    i.edges.splice(0, 1, mkEdge("reviewer", "upstream"), route("upstream", "verdict", "a"));
    expect(errs(i)).toEqual([]);
  });
  it("rejects a fork edge into a condition and a route edge marked fork", () => {
    const g = exampleB();
    g.edges[0] = mkEdge("reviewer", "verdict", true);
    expect(errs(g).join("\n")).toMatch(/fork edge reviewer → verdict: a fork edge may not target a condition node/);
    const h = exampleB();
    h.edges[1] = { ...route("verdict", "ship", "approve"), fork: true };
    expect(errs(h).join("\n")).toMatch(/an edge leaving a condition may not be a fork edge/);
  });
  it("rejects edges out of a condition without a route or with an unknown route", () => {
    const g = exampleB();
    g.edges[1] = mkEdge("verdict", "ship");
    expect(errs(g).join("\n")).toMatch(/edge verdict → ship: an edge leaving condition "verdict" must have a route/);
    const h = exampleB();
    h.edges[1] = route("verdict", "ship", "maybe");
    expect(errs(h).join("\n")).toMatch(/route "maybe" is not one of condition "verdict"'s routes; declared routes: approve, rework/);
  });
  it("rejects route on an edge from a non-condition", () => {
    const g = exampleB();
    g.edges[0] = route("reviewer", "verdict", "approve");
    expect(errs(g).join("\n")).toMatch(/route is only allowed on edges leaving a condition node/);
  });
  it("rejects duplicate and invalid route names, too few routes and a bad default", () => {
    const cases: Array<[any, RegExp]> = [
      [{ routes: [{ name: "a", description: "d" }, { name: "a", description: "d" }] }, /duplicate route name "a"/],
      [{ routes: [{ name: "a", description: "d" }, { name: "Bad Name", description: "d" }] }, /condition.routes\[1\].name must match/],
      [{ routes: [{ name: "a", description: "d" }] }, /at least 2 routes/],
      [{ routes: [{ name: "a", description: "d" }, { name: "b", description: "d" }], default: "c" }, /condition.default "c" does not name one of its routes/],
    ];
    for (const [spec, re] of cases) {
      const g = exampleB();
      g.nodes[1] = condN("verdict", spec);
      g.edges[1] = route("verdict", "ship", spec.routes[0]!.name);
      g.edges[2] = route("verdict", "fix", spec.routes[1]?.name ?? "x");
      expect(errs(g).join("\n"), JSON.stringify(spec)).toMatch(re);
    }
  });
  it("rejects the removed exitCodes and match on a route and a route without a description", () => {
    const g = exampleB();
    (g.nodes[1]!.condition!.routes[0] as any).exitCodes = [0];
    (g.nodes[1]!.condition!.routes[1] as any).match = "x";
    const got = errs(g).join("\n");
    expect(got).toMatch(/condition.routes\[0\] \("?approve"?\)?: "exitCodes" was removed|routes\[0\]: "exitCodes" was removed/);
    expect(got).toMatch(/"match" was removed/);
    const h = exampleB();
    delete (h.nodes[1]!.condition!.routes[0] as any).description;
    expect(errs(h).join("\n")).toMatch(/condition.routes\[0\].description must be a string/);
    const i = exampleB();
    (i.nodes[1]!.condition!.routes[0] as any).extra = 1;
    expect(errs(i).join("\n")).toMatch(/unknown field "extra" in route/);
  });
  it("rejects forbidden node fields on a condition", () => {
    const patches: Array<[Partial<GraphNode>, RegExp]> = [
      [{ maxAttempts: 2 } as any, /"maxAttempts" was removed/],
      [{ skills: ["review"] }, /only allowed on agent and join nodes/],
      [{ command: "echo x" } as any, /"command" was removed/],
      [{ timeoutSec: 3 } as any, /"timeoutSec" was removed/],
      [{ join: { mode: "merge-all" } }, /"join" is only allowed on join nodes/],
      [{ milestone: {} } as any, /"milestone" was removed/],
      [{ output: { files: ["x.md"], summary: true } }, /condition output.files must be \[\]/],
      [{ output: { files: [], summary: true, check: "x" } }, /output.check is not allowed on condition nodes/],
    ];
    for (const [patch, re] of patches) {
      const g = exampleB();
      g.nodes[1] = { ...g.nodes[1]!, ...patch } as GraphNode;
      expect(errs(g).join("\n"), JSON.stringify(patch)).toMatch(re);
    }
  });
  it("accepts an agent feeding two independent conditions", () => {
    const g = exampleB();
    g.nodes.push(condN("second", { routes: [{ name: "yes", description: "d" }, { name: "no", description: "d" }] }));
    g.edges.push(mkEdge("reviewer", "second"));
    expect(errs(g)).toEqual([]);
  });
  it("keeps a condition in its parent's workspace and inherits it to children", () => {
    const g = mkFork2(undefined as any, [
      condN("branch-check", { routes: [{ name: "yes", description: "d" }, { name: "no", description: "d" }] }, ["b1.md"]),
      node("branch-after", ["b1.md"], ["after.md"]),
    ], [mkEdge("b1", "branch-check"), route("branch-check", "branch-after", "yes"), mkEdge("branch-after", "j")]);
    g.nodes[3]!.input.files = ["b1.md", "after.md"];
    expect(errs(g)).toEqual([]);
    expect(validateGraph(g).ok && analyzeWorkspaces(g).workspaceOf["branch-check"]).toBe("a/b1");
    expect(validateGraph(g).ok && analyzeWorkspaces(g).workspaceOf["branch-after"]).toBe("a/b1");
  });
});

describe("condition shared exports", () => {
  it("conditionOf finds the condition child of an agent", () => {
    const g = exampleA();
    expect(conditionOf(g, "test")?.id).toBe("check");
    expect(conditionOf(g, "docs")).toBeUndefined();
    expect(conditionOf(exampleB(), "reviewer")?.id).toBe("verdict");
  });
  it("routeEdges groups all routes, with empty buckets preserved", () => {
    const g = exampleA();
    g.edges.push(route("check", "docs", "pass"));
    const grouped = routeEdges(g, "check");
    expect(Object.keys(grouped)).toEqual(["pass", "fail"]);
    expect(grouped.pass.map((e) => e.to)).toEqual(["docs", "docs"]);
    expect(grouped.fail.map((e) => e.to)).toEqual(["report"]);
    const h = exampleA();
    h.edges = h.edges.filter((e) => e.from !== "check" && !["docs", "report", "final"].includes(e.to));
    expect(routeEdges(h, "check")).toEqual({ pass: [], fail: [] });
  });
});

// ---- isolation, review and mounts ----------------------------------------
describe("isolation and mounts", () => {
  // Keep the home-directory check distinct from the protected /root check.
  const home = "/home/graphview-test";
  beforeEach(() => vi.stubEnv("HOME", home));
  afterEach(() => vi.unstubAllEnvs());

  const withField = (patch: Partial<GraphNode>): Graph => base([withKind(node("a", [], ["a.md"]), patch)], []);
  const mount = (path: string, mode: "ro" | "rw" = "ro", why = "needs the file for verification"): NodeMount => ({ path, mode, why });

  it("accepts old graphs without any of the new fields", () => {
    const g = base([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [["a", "b"]]);
    expect(errs(g)).toEqual([]);
    expect(validateGraph(g).ok && validateGraph(g).ok && (validateGraph(g) as any).graph.nodes[0].isolation).toBeUndefined();
  });

  it("accepts valid isolation on agent nodes", () => {
    for (const iso of ["container", "host"] as const) {
      expect(errs(withField({ isolation: iso }))).toEqual([]);
    }
    expect(effectiveIsolation(node("a", [], ["a.md"]))).toBe("container");
    expect(effectiveIsolation({ ...node("a", [], ["a.md"]), isolation: "host" })).toBe("host");
  });

  it("rejects invalid isolation values and wrong kinds", () => {
    expect(errs(withField({ isolation: "docker" } as any)).join()).toMatch(/isolation must be "container" or "host"/);
    for (const kind of ["join", "milestone", "condition"] as const) {
      const patch: Partial<GraphNode> = { kind, isolation: "host" };
      if (kind === "join") (patch as any).join = { mode: "merge-all" };
      if (kind === "condition") (patch as any).condition = { routes: [{ name: "a", description: "d" }, { name: "b", description: "d" }] };
      const n = withKind(node("n", [], []), patch);
      expect(errs(base([n], [])).join(), kind).toMatch(/isolation is only allowed on agent nodes/);
    }
  });

  it("rejects the removed review field on every node", () => {
    expect(errs(withField({ review: false } as any)).join()).toMatch(/"review" was removed/);
    const j = fork2();
    (j.nodes[3] as any).review = false;
    expect(errs(j).join()).toMatch(/"review" was removed/);
  });

  it("accepts valid mounts on agent and join nodes", () => {
    expect(errs(withField({ mounts: [mount("/tmp/data"), mount("~/notes", "rw")] }))).toEqual([]);
    const j = fork2();
    (j.nodes[3] as any).mounts = [mount("/tmp/x")];
    expect(errs(j)).toEqual([]);
    expect(mountProblem("/home/alice")).toBeNull();
    expect(mountProblem("~/notes")).toBeNull();
    expect(mountProblem("/var/log/app")).toBeNull();
  });

  it.each<[string, RegExp]>([
    ["/", /home directory or filesystem root/],
    [home, /home directory or filesystem root/],
    ["~", /home directory or filesystem root/],
    ["/etc", /protected system directory/],
    ["/usr", /protected system directory/],
    ["/home", /protected system directory/],
    ["/root", /protected system directory/],
    ["/tmp/../etc", /\.\./],
    ["relative/path", /must be absolute/],
    ["C:\\data", /must be absolute/],
    ["/tmp/\0x", /NUL/],
  ])("rejects forbidden mount path %j without using pathProblem rules", (path, reason) => {
    expect(mountProblem(path)).toMatch(reason);
    expect(errs(withField({ mounts: [mount(path)] })).join()).toMatch(reason);
  });

  it("accepts absolute and home-relative mount paths that pathProblem rejects", () => {
    expect(mountProblem("/tmp/ok")).toBeNull();
    expect(mountProblem("~/project-notes")).toBeNull();
    expect(mountProblem("~\\project-notes")).toBeNull();
  });

  it.each([
    "~/.ssh", "~/.ssh/id_ed25519", "~//.ssh", "~//.ssh/id_ed25519", "~\\.ssh", "~/.aws/credentials", "~/.gnupg", "~/.kube/config",
    "~/.config/graphview", "~/.config/graphview/credentials.json", "~/.local/share", "~/.local/share/keyrings",
    "/etc/ssh", "/etc//ssh", "/etc/ssh/ssh_host_ed25519_key", "/etc/shadow", "/etc/ssl", "/root/.ssh", "/proc/self",
    "/run", "/run/user/1000", "/run/user/1000/bus", "/var/run/user/1000",
  ])("rejects mounts inside protected secret locations %j", (path) => {
    expect(mountProblem(path)).toMatch(/protected/);
    expect(errs(withField({ mounts: [mount(path)] })).join()).toMatch(/protected/);
  });

  it("rejects Graphview's config dir when it is overridden outside ~/.config", () => {
    vi.stubEnv("GRAPHVIEW_CONFIG_DIR", "/srv/graphview-config");
    expect(mountProblem("/srv/graphview-config/credentials.json")).toMatch(/config directory/);
    expect(mountProblem("/srv/graphview-config")).toMatch(/config directory/);
    // A parent of the config dir would expose it too.
    expect(mountProblem("/srv")).toMatch(/config directory/);
    expect(mountProblem("/srv/other")).toBeNull();
  });

  it("validates mount mode, why, count, duplicates and rw parents", () => {
    expect(errs(withField({ mounts: [mount("/tmp/x", "rwx" as any)] })).join()).toMatch(/mode must be "ro" or "rw"/);
    expect(errs(withField({ mounts: [mount("/tmp/x", "ro", "short")] })).join()).toMatch(/why must be a non-empty sentence/);
    expect(errs(withField({ mounts: Array.from({ length: 11 }, (_, i) => mount(`/tmp/m${i}`)) })).join()).toMatch(/at most 10/);
    expect(errs(withField({ mounts: [mount("/tmp/x"), mount("/tmp/x")] })).join()).toMatch(/duplicate mount path/);
    expect(errs(withField({ mounts: [mount("/tmp/x", "rw"), mount("/tmp/x/y", "ro")] })).join()).toMatch(/different modes/);
    expect(errs(withField({ mounts: [mount("/tmp/x", "ro"), mount("/tmp/x/y", "ro")] }))).toEqual([]);
    expect(errs(withField({ mounts: ["nope"] as any })).join()).toMatch(/mounts\[0\] must be an object/);
    expect(errs(withField({ mounts: {} as any })).join()).toMatch(/mounts must be an array/);
  });

  it("canonicalises equivalent mount spellings before the protected, duplicate and mode checks", () => {
    vi.stubEnv("HOME", "/home/user");
    try {
      for (const [path, reason] of [
        ["/etc/.", /protected system directory/],
        ["/etc/./", /protected system directory/],
        ["//etc", /protected system directory/],
        ["/usr/.", /protected system directory/],
        ["/home/user/.", /home directory or filesystem root/],
        ["//home/user", /home directory or filesystem root/],
        ["/home/user/./.ssh", /protected home directory/],
        ["/.", /home directory or filesystem root/],
        ["/etc/ssl/.", /parent of the protected/],
        ["~/./.ssh/.", /protected home directory/],
      ] as Array<[string, RegExp]>) {
        expect(mountProblem(path), path).toMatch(reason);
      }
      expect(errs(withField({ mounts: [mount("/tmp/x"), mount("/tmp/./x")] })).join()).toMatch(/duplicate mount path/);
      expect(errs(withField({ mounts: [mount("/tmp/x", "rw"), mount("/tmp/./x/y", "ro")] })).join()).toMatch(/different modes/);
      expect(errs(withField({ mounts: [mount("~/x", "rw"), mount("/home/user/x", "ro")] })).join()).toMatch(/duplicate mount path/);
      expect(errs(withField({ mounts: [mount("~/x", "rw"), mount("/home/user/./x/y", "ro")] })).join()).toMatch(/different modes/);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("rejects mounts on the wrong kinds", () => {
    for (const [patch, re] of [
      [{ kind: "milestone", mounts: [mount("/tmp/x")] }, /mounts are only allowed on agent and join nodes/],
      [{ kind: "condition", condition: { routes: [{ name: "a", description: "d" }, { name: "b", description: "d" }] }, mounts: [mount("/tmp/x")] }, /mounts are only allowed on agent and join nodes/],
    ] as Array<[Partial<GraphNode>, RegExp]>) {
      const n = withKind(node("n", [], []), patch);
      expect(errs(base([n], [])).join()).toMatch(re);
    }
  });
});

// ---- egress --------------------------------------------------------------
describe("egress", () => {
  const withField = (patch: Partial<GraphNode>): Graph => base([withKind(node("a", [], ["a.md"]), patch)], []);
  const allow = (hosts: string[], why = "needs the package registry to install dependencies"): Egress => ({ mode: "allowlist", hosts, why });

  it("accepts old graphs without egress and defaults to open", () => {
    expect(errs(base([node("a", [], ["a.md"])], []))).toEqual([]);
    expect(effectiveEgress(node("a", [], ["a.md"]))).toEqual({ mode: "open" });
    expect(effectiveEgress({ ...node("a", [], ["a.md"]), egress: { mode: "offline" } })).toEqual({ mode: "offline" });
  });

  it("accepts open and offline on agent nodes", () => {
    expect(errs(withField({ egress: { mode: "open" } }))).toEqual([]);
    expect(errs(withField({ egress: { mode: "offline" } }))).toEqual([]);
  });

  it("accepts a valid allowlist and normalises hosts", () => {
    expect(errs(withField({ egress: allow(["example.com", "*.example.org:8443", "API.Example.com:443"]) }))).toEqual([]);
    expect(normalizeEgressHost("Example.COM")).toBe("example.com");
    expect(normalizeEgressHost("*.Example.COM:0443")).toBe("*.example.com:443");
    expect(normalizeEgressHost("a-b.example.com:65535")).toBe("a-b.example.com:65535");
  });

  it.each([
    "", " example.com", "example.com ", "http://example.com", "example.com/path", "user@example.com",
    "example.com?x", "*", "a.*.com", "foo*", "1.2.3.4", "127.0.0.1:80", "::1", "[::1]:80",
    "127.1", "2130706433", "0x7f.1", "0177.0.0.1", "0x7f000001", "127.0.0.01", "1.2.3.4.5",
    "localhost", "foo.localhost", "example.com:0", "example.com:65536", "example.com:abc", "exa mple.com",
    "éxample.com", "-bad.example.com", "bad-.example.com", "bad..example.com",
  ])("rejects the invalid host %j", (host) => {
    expect(normalizeEgressHost(host)).toBeNull();
    expect(errs(withField({ egress: allow([host]) })).join()).toMatch(/hosts\[0\]/);
  });

  it("keeps numeric labels that are part of a real name", () => {
    expect(normalizeEgressHost("1.2.3.4.example.com")).toBe("1.2.3.4.example.com");
    expect(normalizeEgressHost("123.example.com")).toBe("123.example.com");
    expect(normalizeEgressHost("v1.2.example.com")).toBe("v1.2.example.com");
  });

  it("requires at least one host and rejects duplicates after normalisation", () => {
    expect(errs(withField({ egress: allow([]) })).join()).toMatch(/at least one entry/);
    expect(errs(withField({ egress: allow(["Example.com", "example.com"]) })).join()).toMatch(/duplicates "example.com"/);
    expect(errs(withField({ egress: allow(["example.com", "api.example.com"]) }))).toEqual([]);
  });

  it("rejects overlong labels and names", () => {
    expect(normalizeEgressHost(`${"a".repeat(64)}.example.com`)).toBeNull();
    expect(normalizeEgressHost(`${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.${"d".repeat(60)}.example.com`)).toBeNull();
    expect(normalizeEgressHost(`${"a".repeat(63)}.example.com`)).not.toBeNull();
  });

  it("caps the allowlist at 20 hosts", () => {
    expect(errs(withField({ egress: allow(Array.from({ length: 21 }, (_, i) => `h${i}.example.com`)) })).join()).toMatch(/at most 20/);
    expect(errs(withField({ egress: allow(Array.from({ length: 20 }, (_, i) => `h${i}.example.com`)) }))).toEqual([]);
  });

  it("allows hosts and why only on allowlist", () => {
    expect(errs(withField({ egress: { mode: "offline", hosts: ["example.com"] } as any })).join()).toMatch(/hosts is only allowed/);
    expect(errs(withField({ egress: { mode: "open", why: "because it is open" } as any })).join()).toMatch(/why is only allowed/);
  });

  it("rejects unknown fields, bad modes and bad allowlist members", () => {
    expect(errs(withField({ egress: { mode: "offline", nope: 1 } as any })).join()).toMatch(/unknown field "nope"/);
    expect(errs(withField({ egress: { mode: "sometimes" } as any })).join()).toMatch(/mode must be/);
    expect(errs(withField({ egress: { mode: "allowlist", hosts: "example.com", why: "needs the registry here" } as any })).join()).toMatch(/hosts must be an array/);
    expect(errs(withField({ egress: allow(["example.com"], "short") })).join()).toMatch(/why must be a non-empty sentence/);
    expect(errs(withField({ egress: "offline" as any })).join()).toMatch(/egress must be an object/);
  });

  it("rejects egress on condition and milestone nodes", () => {
    for (const [patch, re] of [
      [{ kind: "milestone", egress: { mode: "offline" } }, /egress is only allowed on agent and join nodes/],
      [{ kind: "condition", condition: { routes: [{ name: "a", description: "d" }, { name: "b", description: "d" }] }, egress: { mode: "offline" } }, /egress is only allowed on agent and join nodes/],
    ] as Array<[Partial<GraphNode>, RegExp]>) {
      expect(errs(base([withKind(node("n", [], []), patch)], [])).join()).toMatch(re);
    }
  });

  it("allows egress on join nodes", () => {
    const j = fork2();
    (j.nodes[3] as any).egress = { mode: "offline" };
    expect(errs(j)).toEqual([]);
  });

  it("rejects a non-open egress on host isolation but allows open", () => {
    expect(errs(withField({ isolation: "host", egress: { mode: "offline" } })).join()).toMatch(/only enforceable in containers/);
    expect(errs(withField({ isolation: "host", egress: allow(["example.com"]) })).join()).toMatch(/only enforceable in containers/);
    expect(errs(withField({ isolation: "host", egress: { mode: "open" } }))).toEqual([]);
    expect(errs(withField({ isolation: "container", egress: { mode: "offline" } }))).toEqual([]);
  });
});

// ---- services -------------------------------------------------------------
describe("services", () => {
  const svc = (kind: "postgres" | "redis", seed?: string) => ({ kind, ...(seed ? { seed } : {}) });
  const withServices = (services: unknown, nodes: GraphNode[] = [node("a", [], ["a.md"])]): Graph =>
    ({ ...base(nodes, []), services } as Graph);

  it("accepts declared services on a container graph and old graphs without them", () => {
    expect(errs(withServices([svc("postgres", "db/seed.sql"), svc("redis")]))).toEqual([]);
    expect(errs(base([node("a", [], ["a.md"])], []))).toEqual([]);
  });

  it("accepts a join node as the container worker", () => {
    expect(errs({ ...fork2(), services: [svc("redis")] })).toEqual([]);
  });

  it("rejects bad shape, kinds, duplicates and unknown fields", () => {
    for (const [value, re] of [
      [{}, /services must be an array/],
      [[1], /services\[0\] must be an object/],
      [[svc("postgres"), svc("postgres")], /duplicate service kind "postgres"/],
      [[{ kind: "mysql" }], /kind must be "postgres" or "redis"/],
      [[{ ...svc("redis"), image: "x" }], /unknown field "image"/],
      [[svc("postgres"), svc("redis"), svc("redis")], /at most 2/],
    ] as Array<[unknown, RegExp]>) expect(errs(withServices(value)).join("\n")).toMatch(re);
  });

  it("validates seed paths and the postgres suffix", () => {
    expect(errs(withServices([svc("postgres", "/abs/seed.sql")])).join()).toMatch(/absolute path/);
    expect(errs(withServices([svc("postgres", "a/../seed.sql")])).join()).toMatch(/\.\./);
    expect(errs(withServices([svc("postgres", "seed.txt")])).join()).toMatch(/must end with \.sql/);
    expect(errs(withServices([svc("redis", "redis/commands.txt")]))).toEqual([]);
    expect(errs(withServices([{ kind: "redis", seed: 3 }])).join()).toMatch(/seed must be a string/);
    // The seed is opened literally at lane start, so a glob or a directory is rejected here instead.
    expect(errs(withServices([svc("postgres", "db/*.sql")])).join()).toMatch(/literal file path/);
    expect(errs(withServices([svc("redis", "redis/")])).join()).toMatch(/name a file/);
    expect(errs(withServices([svc("redis", ".")])).join()).toMatch(/name a file/);
    expect(errs(withServices([svc("redis", "redis/.")])).join()).toMatch(/name a file/);
  });

  it("rejects services with host nodes or without a container agent/join", () => {
    expect(errs(withServices([svc("redis")], [{ ...node("a", [], ["a.md"]), isolation: "host" }])).join()).toMatch(/not available to host nodes/);
    const milestone = withKind(node("m", [], []), { kind: "milestone" });
    expect(errs(withServices([svc("redis")], [milestone])).join()).toMatch(/at least one container agent or join node/);
  });
});

// ---- loops: condition route edges back to an ancestor ----------------------
/** write → review (agent) → verdict (condition): "approve" goes on to ship, "rework" loops back to write. */
const loopGraph = (): Graph => mkGraph([
  node("write", [], ["draft.md"]),
  node("review", ["draft.md"], ["review.md"]),
  condN("verdict", { routes: [{ name: "approve", description: "good" }, { name: "rework", description: "needs work" }], default: "approve" }),
  node("ship", ["review.md"], ["ship.md"]),
], [
  mkEdge("write", "review"), mkEdge("review", "verdict"),
  route("verdict", "ship", "approve"), route("verdict", "write", "rework"),
]);

describe("loops", () => {
  it("accepts a condition route edge that points back to an ancestor and lists it in backEdges", () => {
    const g = loopGraph();
    expect(errs(g)).toEqual([]);
    expect(backEdges(g).map((e) => `${e.from}→${e.to}:${e.route}`)).toEqual(["verdict→write:rework"]);
    expect(backEdges(base([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [["a", "b"]]))).toEqual([]);
    expect(backEdges(exampleB())).toEqual([]); // forward routes are not back edges
  });

  it("accepts a loop back to the condition's own parent and to a far ancestor", () => {
    const g = loopGraph();
    g.edges[3] = route("verdict", "review", "rework");
    expect(errs(g)).toEqual([]);
    expect(backEdges(g).map((e) => e.to)).toEqual(["review"]);
    expect([...loopBody(g, backEdges(g)[0]!)].sort()).toEqual(["review", "verdict"]);
    const h = loopGraph();
    expect([...loopBody(h, backEdges(h)[0]!)].sort()).toEqual(["review", "verdict", "write"]);
  });

  it("keeps readiness and workspaces on the DAG without the back edge", () => {
    const g = loopGraph();
    const ws = analyzeWorkspaces(g);
    expect(ws.workspaceOf.write).toBe("main");
    expect(ws.workspaceOf.verdict).toBe("main");
    expect(ws.groups).toEqual([]);
  });

  it("rejects every cycle that is not a condition route edge back to an ancestor", () => {
    const plain = base([node("a", ["c.md"], ["a.md"]), node("b", ["a.md"], ["b.md"]), node("c", ["b.md"], ["c.md"])], [["a", "b"], ["b", "c"], ["c", "a"]]);
    expect(errs(plain).join("\n")).toMatch(/cycle detected/);
    // Two route edges of one condition may both loop back (to different ancestors).
    const g = loopGraph();
    g.edges.push(route("verdict", "review", "rework"));
    expect(errs(g)).toEqual([]);
    expect(backEdges(g).map((e) => e.to).sort()).toEqual(["review", "write"]);
    // A cycle among agents only, next to a valid condition: still rejected.
    const h = loopGraph();
    h.nodes.push(node("x", ["y.md"], ["x.md"]), node("y", ["x.md"], ["y.md"]));
    h.edges.push(mkEdge("x", "y"), mkEdge("y", "x"));
    expect(errs(h).join("\n")).toMatch(/cycle detected among: x, y|cycle detected among: y, x/);
    // A route edge from a condition into a node that only it feeds is a cycle with no entry.
    const i = mkGraph([node("a", [], ["a.md"]), condN("c", { routes: [{ name: "p", description: "d" }, { name: "q", description: "d" }] }), node("b", [], ["b.md"])],
      [mkEdge("a", "c"), route("c", "b", "p"), route("c", "b", "q")]);
    expect(errs(i).join("\n")).toMatch(/duplicate edge/);
  });

  it("rejects a loop that crosses a fork/join boundary", () => {
    // The loop body contains a whole fork group: write → fork(b1,b2) → join → review → verdict → back to write.
    const g = mkGraph([
      node("write", [], ["w.md"]), node("b1", ["w.md"], ["b1.md"]), node("b2", ["w.md"], ["b2.md"]),
      mkJoin("j", ["b1.md", "b2.md"]), node("review", ["b1.md"], ["review.md"]),
      condN("verdict", { routes: [{ name: "ok", description: "d" }, { name: "again", description: "d" }] }),
      node("ship", ["review.md"], ["ship.md"]),
    ], [
      mkEdge("write", "b1", true), mkEdge("write", "b2", true), mkEdge("b1", "j"), mkEdge("b2", "j"),
      mkEdge("j", "review"), mkEdge("review", "verdict"), route("verdict", "ship", "ok"), route("verdict", "write", "again"),
    ]);
    expect(errs(g).join("\n")).toMatch(/a loop may not cross a fork\/join boundary/);
    // A loop entirely inside one branch is fine.
    const h = mkGraph([
      node("write", [], ["w.md"]), node("b1", ["w.md"], ["b1.md"]), node("b2", ["w.md"], ["b2.md"]),
      condN("verdict", { routes: [{ name: "ok", description: "d" }, { name: "again", description: "d" }] }, ["b1.md"]),
      node("fix", ["b1.md"], ["fix.md"]), mkJoin("j", ["fix.md", "b2.md"]),
    ], [
      mkEdge("write", "b1", true), mkEdge("write", "b2", true), mkEdge("b1", "verdict"),
      route("verdict", "fix", "ok"), route("verdict", "b1", "again"), mkEdge("fix", "j"), mkEdge("b2", "j"),
    ]);
    expect(errs(h)).toEqual([]);
    expect(backEdges(h).map((e) => e.to)).toEqual(["b1"]);
    // A back edge from inside a branch to the fork source (outside the branch) crosses the boundary.
    const i = mkGraph([
      node("write", [], ["w.md"]), node("b1", ["w.md"], ["b1.md"]), node("b2", ["w.md"], ["b2.md"]),
      condN("verdict", { routes: [{ name: "ok", description: "d" }, { name: "again", description: "d" }] }, ["b1.md"]),
      node("fix", ["b1.md"], ["fix.md"]), mkJoin("j", ["fix.md", "b2.md"]),
    ], [
      mkEdge("write", "b1", true), mkEdge("write", "b2", true), mkEdge("b1", "verdict"),
      route("verdict", "fix", "ok"), route("verdict", "write", "again"), mkEdge("fix", "j"), mkEdge("b2", "j"),
    ]);
    expect(errs(i).join("\n")).toMatch(/a loop may not cross a fork\/join boundary|cycle/);
  });

  it("does not turn a fork edge or an ordinary route edge into a back edge", () => {
    const g = loopGraph();
    g.edges[3] = { ...route("verdict", "write", "rework"), fork: true };
    expect(errs(g).join("\n")).toMatch(/an edge leaving a condition may not be a fork edge|may not be a fork edge/);
  });
});

// ---- fanout / reduce ------------------------------------------------------
const fanoutN = (id: string, listFile = "items.json", patch: Partial<GraphNode> = {}): GraphNode => ({
  ...node(id, [], []), prompt: "", kind: "fanout", fanout: { listFile }, ...patch,
});
const reduceN = (id: string, input: string[] = [], output: string[] = [], join: any = { mode: "reduce" }): GraphNode =>
  ({ ...node(id, input, output), prompt: "", kind: "join", join });
/** scan → fanout → review → reduce → report. */
const fanoutGraph = (patch: { body?: Partial<GraphNode>; reduce?: Partial<GraphNode>; extraNodes?: GraphNode[]; extraEdges?: GraphEdge[] } = {}): Graph => mkGraph([
  node("scan", [], ["items.json"]),
  fanoutN("f"),
  { ...node("review", ["items.json"], ["reports/{{index}}.md"]), ...patch.body },
  { ...reduceN("r", [], ["reduced.md"]), ...patch.reduce },
  node("report", ["reduced.md"], ["report.md"]),
  ...(patch.extraNodes ?? []),
], [
  mkEdge("scan", "f"), mkEdge("f", "review"), mkEdge("review", "r"), mkEdge("r", "report"),
  ...(patch.extraEdges ?? []),
]);

describe("fanout and reduce", () => {
  it("accepts a fanout body with one exit feeding its reduce join", () => {
    expect(errs(fanoutGraph())).toEqual([]);
  });

  it("accepts a ro mount on a body node and a reduce check", () => {
    const g = fanoutGraph({
      body: { mounts: [{ path: "/tmp/x", mode: "ro", why: "reads the shared reference data" }] },
      reduce: { output: { files: ["reduced.md"], summary: true, check: "echo x" } },
    });
    expect(errs(g)).toEqual([]);
  });

  it("exempts placeholder inputs from upstream provenance", () => {
    const g = fanoutGraph({ body: { input: { files: ["{{index}}.md"] } } });
    expect(errs(g)).toEqual([]);
  });

  it("validates the fanout spec shape and the fields it forbids", () => {
    const cases: Array<[(g: Graph) => void, RegExp]> = [
      [(g) => { delete (g.nodes[1] as any).fanout; }, /fanout is required on fanout nodes/],
      [(g) => { g.nodes[1]!.output.files = ["x.md"]; }, /fanout output.files must be \[\]/],
      [(g) => { g.nodes[1]!.model = "m"; }, /model is not allowed on fanout nodes/],
      [(g) => { g.nodes[1]!.output.check = "echo x"; }, /output.check is not allowed on fanout nodes/],
      [(g) => { g.nodes[1]!.isolation = "host"; }, /isolation is only allowed on agent nodes/],
      [(g) => { g.nodes[1]!.mounts = [{ path: "/tmp/x", mode: "ro", why: "needs the file for verification" }]; }, /mounts are only allowed on agent and join nodes/],
      [(g) => { g.nodes[1]!.skills = ["review"]; }, /skills are only allowed on agent and join nodes/],
    ];
    for (const [mutate, re] of cases) {
      const g = fanoutGraph();
      mutate(g);
      expect(errs(g).join("\n"), String(re)).toMatch(re);
    }
    expect(errs(base([{ ...node("a", [], ["a.md"]), fanout: { listFile: "x.json" } }], [])).join("\n")).toMatch(/"fanout" is only allowed on fanout nodes/);
  });

  it("requires a plain producer edge, a plain entry edge and a produced list file", () => {
    const forkIn = fanoutGraph();
    forkIn.edges[0] = { ...forkIn.edges[0]!, fork: true };
    expect(errs(forkIn).join("\n")).toMatch(/incoming edge must be a plain edge/);
    const twoIn = fanoutGraph({ extraNodes: [node("other", [], ["other.md"])], extraEdges: [mkEdge("other", "f")] });
    expect(errs(twoIn).join("\n")).toMatch(/exactly one incoming edge/);
    const twoOut = fanoutGraph({ extraNodes: [node("other", [], ["other.md"])], extraEdges: [mkEdge("f", "other")] });
    expect(errs(twoOut).join("\n")).toMatch(/exactly one outgoing edge/);
    const notProduced = fanoutGraph();
    notProduced.nodes[0]!.output.files = ["other.json"];
    expect(errs(notProduced).join("\n")).toMatch(/not produced by its producer/);
    const notAgent = fanoutGraph();
    notAgent.nodes[0] = joinN("scan", [], { mode: "merge-all" }, ["items.json"]);
    expect(errs(notAgent).join("\n")).toMatch(/producer must be an agent node/);
  });

  it("keeps the body agents-only, container-isolated and free of rw mounts", () => {
    expect(errs(fanoutGraph({ body: { kind: "milestone", output: { files: [], summary: true } } })).join("\n")).toMatch(/body may only contain agent nodes/);
    expect(errs(fanoutGraph({ body: { isolation: "host" } })).join("\n")).toMatch(/must be container-isolated/);
    expect(errs(fanoutGraph({ body: { mounts: [{ path: "/tmp/x", mode: "rw", why: "writes the shared cache there" }] } })).join("\n")).toMatch(/may not have rw mounts/);
  });

  it("requires every exit output to be instance-specific and every body node to reach the reduce", () => {
    expect(errs(fanoutGraph({ body: { output: { files: ["reports/all.md"], summary: true } } })).join("\n")).toMatch(/must contain \{\{index\}\} or \{\{key\}\}/);
    const out = fanoutGraph({ extraNodes: [node("stray", ["items.json"], ["stray.md"])], extraEdges: [mkEdge("review", "stray")] });
    const s = errs(out).join("\n");
    expect(s).toMatch(/body exit "stray" does not feed the reduce join/);
    expect(s).toMatch(/stray\.md" must contain \{\{index\}\} or \{\{key\}\}/);
  });

  it("links every body exit to exactly one reduce join", () => {
    const noReduce = fanoutGraph();
    noReduce.nodes = noReduce.nodes.filter((n) => n.id !== "r" && n.id !== "report");
    noReduce.edges = noReduce.edges.filter((e) => e.from !== "r" && e.to !== "r");
    expect(errs(noReduce).join("\n")).toMatch(/must feed exactly one reduce join/);
    const extraParent = fanoutGraph({ extraNodes: [node("other", [], ["other.md"])], extraEdges: [mkEdge("other", "r")] });
    expect(errs(extraParent).join("\n")).toMatch(/parent "other" is not an exit of the fanout body/);
    const noFanout = mkGraph([node("a", [], ["a.md"]), reduceN("r", ["a.md"])], [mkEdge("a", "r")]);
    expect(errs(noFanout).join("\n")).toMatch(/reduce join must be fed by exactly one fanout group/);
    const twoReduces = fanoutGraph({ extraNodes: [reduceN("r2", [], ["r2.md"])], extraEdges: [mkEdge("review", "r2")] });
    expect(errs(twoReduces).join("\n")).toMatch(/must feed exactly one reduce join/);
  });

  it("forbids pickBy and criteria on a reduce", () => {
    expect(errs(fanoutGraph({ reduce: { join: { mode: "reduce", pickBy: "user" } } })).join("\n")).toMatch(/forbidden when join.mode is "reduce"/);
    expect(errs(fanoutGraph({ reduce: { join: { mode: "reduce", criteria: "x" } } })).join("\n")).toMatch(/forbidden when join.mode is "reduce"/);
  });

  it("rejects {{item}} everywhere and {{index}}/{{key}} outside a body", () => {
    const inBody = fanoutGraph({ body: { prompt: "use {{item}}" } });
    expect(errs(inBody).join("\n")).toMatch(/\{\{item\}\}" is never substituted/);
    const noFanout = base([node("a", [], ["a.md"])], []);
    noFanout.nodes[0]!.prompt = "{{item}}";
    expect(errs(noFanout).join("\n")).toMatch(/never substituted/);
    const outside = fanoutGraph();
    outside.nodes.find((n) => n.id === "report")!.prompt = "{{index}}";
    expect(errs(outside).join("\n")).toMatch(/only allowed in a fanout body/);
    const label = fanoutGraph();
    label.edges[0]!.label = "{{index}}";
    expect(errs(label).join("\n")).toMatch(/only allowed in a fanout body/);
    const listFile = fanoutGraph();
    listFile.nodes[0]!.output.files = ["*.json"]; // produced, so only the placeholder is wrong
    listFile.nodes[1]!.fanout = { listFile: "{{index}}.json" };
    expect(errs(listFile).join("\n")).toMatch(/only allowed in a fanout body/);
  });

  it("rejects spaced placeholder spellings nothing substitutes", () => {
    const outside = fanoutGraph();
    outside.nodes.find((n) => n.id === "report")!.prompt = "template {{ index }} here";
    expect(errs(outside).join("\n")).toMatch(/\{\{ index \}\}" is not substituted; write \{\{index\}\}/);
    const inBody = fanoutGraph({ body: { prompt: "write {{ key }}" } });
    expect(errs(inBody).join("\n")).toMatch(/\{\{ key \}\}" is not substituted; write \{\{key\}\}/);
    const item = fanoutGraph({ body: { prompt: "use {{ item }}" } });
    expect(errs(item).join("\n")).toMatch(/\{\{item\}\}" is never substituted/);
    // A body exit output relying on the spaced form does not make instances distinct.
    const exit = fanoutGraph({ body: { output: { files: ["reports/{{ index }}.md"], summary: true } } });
    expect(errs(exit).join("\n")).toMatch(/is not substituted/);
  });

  it("allows placeholders where an instance templates: body output.check, reduce input.files and the goal", () => {
    const g = fanoutGraph({
      body: { output: { files: ["reports/{{index}}.md"], summary: true, check: "test -f reports/{{index}}.md" } },
      reduce: { input: { files: ["reports/{{index}}.md"] } },
    });
    g.goal = "one report per item (reports/{{key}}.md)";
    expect(errs(g)).toEqual([]);
    // A reduce's output.check is not per-instance, so it stays rejected.
    const reduceCheck = fanoutGraph({ reduce: { output: { files: ["reduced.md"], summary: true, check: "test -f {{index}}.md" } } });
    expect(errs(reduceCheck).join("\n")).toMatch(/only allowed in a fanout body/);
  });

  it("applies the body rules to side nodes and rejects parents from outside", () => {
    const side = fanoutGraph({
      extraNodes: [{ ...node("side", [], ["side.md"]), isolation: "host", mounts: [{ path: "/tmp/x", mode: "rw", why: "writes the shared cache there" }] }],
      extraEdges: [mkEdge("review", "side")],
    });
    const s = errs(side).join("\n");
    expect(s).toMatch(/must be container-isolated/);
    expect(s).toMatch(/may not have rw mounts/);
    const extraParent = fanoutGraph({
      extraNodes: [{ ...node("other", [], ["other.md"]), isolation: "host" }],
      extraEdges: [mkEdge("other", "review")],
    });
    expect(errs(extraParent).join("\n")).toMatch(/may only be entered from the fanout or another body node/);
  });

  it("rejects a loop inside a fanout body", () => {
    const g = fanoutGraph({
      extraNodes: [
        condN("gate", { routes: [{ name: "again", description: "d" }, { name: "done", description: "d" }] }),
        node("end", ["report.md"], ["end.md"]),
      ],
      extraEdges: [mkEdge("report", "gate"), route("gate", "review", "again"), route("gate", "end", "done")],
    });
    expect(errs(g).join("\n")).toMatch(/fanout body may not contain a loop/);
  });

  it("rejects fanout and reduce in a library part", () => {
    const r = validatePart([fanoutN("f"), reduceN("r")], [], ["f"], [{ node: "r" }]);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/fanout nodes are not allowed in a part/);
    expect(r.errors.join("\n")).toMatch(/reduce joins are not allowed in a part/);
  });

  it("keeps a reduce join in its body's lane and picks the fork join for the group", () => {
    const g = mkGraph([
      node("start", [], ["start.md"]),
      node("left", [], ["items.json"]),
      node("right", [], ["right.md"]),
      fanoutN("f"),
      node("review", [], ["reports/{{index}}.md"]),
      reduceN("r", [], ["reduced.md"]),
      joinN("j", [], { mode: "merge-all" }, []),
    ], [
      mkEdge("start", "left", true), mkEdge("start", "right", true),
      mkEdge("left", "f"), mkEdge("f", "review"), mkEdge("review", "r"),
      mkEdge("r", "j"), mkEdge("right", "j"),
    ]);
    expect(errs(g)).toEqual([]);
    const a = analyzeWorkspaces(g);
    expect(a.workspaceOf.review).toBe("start/left");
    expect(a.workspaceOf.r).toBe("start/left");
    expect(a.groups).toHaveLength(1);
    expect(a.groups[0]!.join).toBe("j");
    expect(a.groups[0]!.branches.map((b) => b.root).sort()).toEqual(["left", "right"]);
  });
});

// ---- loading existing graph.json files ---------------------------------------
describe("loadGraph", () => {
  it("silently drops parallelCap, maxAttempts, review and milestone.approve/scope and is not legacy", () => {
    const raw = {
      ...base([
        { ...node("a", [], ["a.md"]), maxAttempts: 3, review: false } as GraphNode,
        { ...mkMile("m", ["a.md"]), milestone: { approve: true, scope: "working-tree" } } as GraphNode,
        { ...mkMile("n", ["a.md"]), milestone: {} } as GraphNode,
      ], [["a", "m"], ["a", "n"]]),
      parallelCap: 4,
    };
    const before = JSON.stringify(raw);
    const loaded = loadGraph(raw);
    expect(loaded.legacy).toBeUndefined();
    expect(JSON.stringify(raw)).toBe(before); // the input is not modified
    const g = loaded.graph as any;
    expect(g.parallelCap).toBeUndefined();
    expect(g.nodes[0].maxAttempts).toBeUndefined();
    expect(g.nodes[0].review).toBeUndefined();
    expect(g.nodes[1].milestone).toBeUndefined();
    expect(g.nodes[2].milestone).toBeUndefined();
    expect(errs(loaded.graph)).toEqual([]); // and what is left is a valid graph
  });

  it("keeps a graph that has the removed fields invalid as a NEW proposal but loadable", () => {
    const raw = { ...base([{ ...node("a", [], ["a.md"]), maxAttempts: 3 } as GraphNode], []), parallelCap: 2 };
    expect(errs(raw).join("\n")).toMatch(/parallelCap was removed[\s\S]*"maxAttempts" was removed/);
    expect(errs(loadGraph(raw).graph)).toEqual([]);
  });

  it("drops global Run-setting fields on load so a graph saved before the fix still opens", () => {
    const raw = { ...base([{ ...node("a", [], ["a.md"]), raiseAfter: 3 } as any], []), checkTimeoutSec: 30 };
    expect(errs(raw).length).toBeGreaterThan(0); // invalid as a new proposal
    const g = loadGraph(raw).graph as any;
    expect(g.checkTimeoutSec).toBeUndefined();
    expect(g.nodes[0].raiseAfter).toBeUndefined();
    expect(errs(loadGraph(raw).graph)).toEqual([]);
  });

  it("drops global Run-setting fields inside subgraph child graphs too", () => {
    const child = { ...base([{ ...node("leaf", [], ["sub.md"]), raiseAfter: 3 } as any], []), checkTimeoutSec: 30 };
    const parent = base([{
      id: "sub", title: "sub", prompt: "", input: { files: [] }, output: { files: ["sub.md"], summary: true },
      kind: "subgraph", subgraph: { graph: child, exits: [{ node: "leaf" }] },
    } as any], []);
    expect(errs({ ...parent, checkTimeoutSec: 30 }).join("\n")).toMatch(/is a global Run setting/); // invalid as a new proposal
    const g = loadGraph({ ...parent, checkTimeoutSec: 30 }).graph as any;
    expect(g.checkTimeoutSec).toBeUndefined();
    expect(g.nodes[0].subgraph.graph.checkTimeoutSec).toBeUndefined();
    expect(g.nodes[0].subgraph.graph.nodes[0].raiseAfter).toBeUndefined();
    expect(errs(g)).toEqual([]);
  });

  it("flags command nodes, timeoutSec, exitCodes and match as legacy with a reason, keeping them for display", () => {
    const command = { ...node("t", [], ["t.md"]), kind: "command", command: "npm test", timeoutSec: 30 };
    const cond = condN("c", { routes: [{ name: "pass", description: "d", exitCodes: [0] }, { name: "fail", description: "d", match: "x" }] });
    const raw = base([command as unknown as GraphNode, cond], [["t", "c"]]);
    const loaded = loadGraph(raw);
    expect(loaded.legacy).toMatch(/no longer exist/);
    expect(loaded.legacy).toContain('command node "t"');
    expect(loaded.legacy).toContain('timeoutSec on "t"');
    expect(loaded.legacy).toContain('exitCodes on route "pass" of "c"');
    expect(loaded.legacy).toContain('match on route "fail" of "c"');
    expect((loaded.graph.nodes[0] as any).command).toBe("npm test"); // still there for display
    expect(errs(loaded.graph).length).toBeGreaterThan(0); // never valid under the new model
    for (const one of [{ ...node("a", [], ["a.md"]), timeoutSec: 5 }, { ...node("a", [], ["a.md"]), command: "x" }]) {
      expect(loadGraph(base([one as GraphNode], [])).legacy).toBeTruthy();
    }
  });

  it("rejects the removed exitCodes and match on nodes and edges", () => {
    const n = { ...node("a", [], ["a.md"]), exitCodes: [0], match: "x" } as GraphNode;
    const got = errs(base([n], [])).join("\n");
    expect(got).toMatch(/node "a": "exitCodes" was removed/);
    expect(got).toMatch(/node "a": "match" was removed/);
    const g = base([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [["a", "b"]]);
    Object.assign(g.edges[0]!, { exitCodes: [0], match: "x" });
    const edge = errs(g).join("\n");
    expect(edge).toMatch(/edge a → b: "exitCodes" was removed/);
    expect(edge).toMatch(/edge a → b: "match" was removed/);
  });

  it("flags node and edge exitCodes and match as legacy, keeping them for display", () => {
    const n = { ...node("a", [], ["a.md"]), exitCodes: [0], match: "x" } as GraphNode;
    const g = base([n, node("b", ["a.md"], ["b.md"])], [["a", "b"]]);
    Object.assign(g.edges[0]!, { exitCodes: [1] });
    const loaded = loadGraph(g);
    expect(loaded.legacy).toContain('exitCodes on "a"');
    expect(loaded.legacy).toContain('match on "a"');
    expect(loaded.legacy).toContain('exitCodes on edge a → b');
    expect((loaded.graph.nodes[0] as any).exitCodes).toEqual([0]); // still there for display
    expect(errs(loaded.graph).length).toBeGreaterThan(0); // never valid under the new model
  });

  it("copes with junk input without throwing", () => {
    expect(loadGraph(null).legacy).toBeUndefined();
    expect(loadGraph({ nodes: "nope" }).legacy).toBeUndefined();
    expect(loadGraph({ nodes: [null, 3, { id: "x", condition: { routes: "nope" } }] }).legacy).toBeUndefined();
  });
});

// ---- subgraph nodes ----------------------------------------------------------
describe("subgraph nodes", () => {
  const child = (nodes: GraphNode[], edges: [string, string][] = []): Graph => base(nodes, edges);
  const sg = (id: string, graph: Graph, exits: string[], over: Partial<GraphNode> = {}): GraphNode => ({
    id, title: id, prompt: "", input: { files: [] }, output: { files: [], summary: true },
    kind: "subgraph", subgraph: { graph, exits: exits.map((node) => ({ node })) }, ...over,
  });

  it("accepts a parent → child → parent chain with a covered contract", () => {
    const g = base([
      node("start", [], ["start.md"]),
      sg("sub", child([node("leaf", ["start.md"], ["sub.md"])]), ["leaf"],
        { input: { files: ["start.md"] }, output: { files: ["sub.md"], summary: true } }),
      node("after", ["sub.md"], ["after.md"]),
    ], [["start", "sub"], ["sub", "after"]]);
    expect(errs(g)).toEqual([]);
  });

  it("requires subgraph on subgraph nodes and forbids it elsewhere", () => {
    expect(errs(base([withKind(node("n", [], ["n.md"]), { kind: "subgraph" })], [])).join("\n")).toMatch(/subgraph is required/);
    const c = child([node("leaf", [], ["x.md"])]);
    expect(errs(base([withKind(node("n", [], ["n.md"]), { subgraph: { graph: c, exits: [{ node: "leaf" }] } })], [])).join("\n"))
      .toMatch(/"subgraph" is only allowed on subgraph nodes/);
  });

  it("rejects fields that need a runtime node", () => {
    const c = child([node("leaf", [], ["x.md"])]);
    const cases: Array<[Partial<GraphNode>, RegExp]> = [
      [{ model: "m" }, /model is not allowed on subgraph/],
      [{ isolation: "host" }, /isolation is only allowed on agent/],
      [{ mounts: [{ path: "/tmp/example-data", mode: "ro", why: "needs the example data" }] }, /mounts are only allowed/],
      [{ skills: ["example-skill"] }, /skills are only allowed/],
      [{ join: { mode: "merge-all" } }, /"join" is only allowed on join/],
      [{ condition: { routes: [] } } as any, /"condition" is only allowed on condition/],
      [{ output: { files: ["x.md"], summary: true, check: "true" } }, /output.check is not allowed on subgraph/],
    ];
    for (const [patch, re] of cases) {
      expect(errs(base([sg("sub", c, ["leaf"], patch)], [])).join("\n"), JSON.stringify(patch)).toMatch(re);
    }
  });

  it("reuses validatePart on the child (milestone, bad exit, unreachable)", () => {
    expect(errs(base([sg("sub", child([mileN("m", [])]), ["m"])], [])).join("\n"))
      .toMatch(/subgraph "sub": node "m": milestone nodes are not allowed in a part/);
    const c = child([node("a", [], ["a.md"]), node("b", ["a.md"], ["b.md"])], [["a", "b"]]);
    expect(errs(base([sg("sub", c, ["ghost"], { output: { files: ["b.md"], summary: true } })], [])).join("\n"))
      .toMatch(/subgraph "sub": exit "ghost" does not name a node in the part/);
  });

  it("checks the contract bridge in both directions", () => {
    const needsInput = child([node("leaf", ["needed.md"], ["x.md"])]);
    expect(errs(base([sg("sub", needsInput, ["leaf"], { output: { files: ["x.md"], summary: true } })], [])).join("\n"))
      .toMatch(/entry "leaf" needs input "needed.md"/);

    const writes = child([node("leaf", [], ["x.md"])]);
    expect(errs(base([sg("sub", writes, ["leaf"])], [])).join("\n"))
      .toMatch(/exit "leaf" writes "x.md" but subgraph.output.files does not cover it/);

    expect(errs(base([sg("sub", writes, ["leaf"], { output: { files: ["x.md", "y.md"], summary: true } })], [])).join("\n"))
      .toMatch(/subgraph.output.files declares "y.md" but no exit writes it/);
  });

  it("rejects fork edges at a subgraph node and back edges ending on one", () => {
    const c = child([node("leaf", [], ["x.md"])]);
    const sub = sg("sub", c, ["leaf"], { output: { files: ["x.md"], summary: true } });
    const forked = mkGraph(
      [node("a", [], ["a.md"]), sub, node("b", ["a.md"], ["b.md"]), mkJoin("j", ["x.md", "b.md"])],
      [mkEdge("a", "sub", true), mkEdge("a", "b", true), mkEdge("sub", "j"), mkEdge("b", "j")],
    );
    expect(errs(forked).join("\n")).toMatch(/a fork edge may not target a subgraph node|branch root/);

    const leaving = mkGraph(
      [node("a", [], ["a.md"]), sg("sub", c, ["leaf"], { input: { files: ["a.md"] }, output: { files: ["x.md"], summary: true } }),
        node("b1", ["x.md"], ["b1.md"]), node("b2", ["x.md"], ["b2.md"]), mkJoin("j", ["b1.md", "b2.md"])],
      [mkEdge("a", "sub"), mkEdge("sub", "b1", true), mkEdge("sub", "b2", true), mkEdge("b1", "j"), mkEdge("b2", "j")],
    );
    expect(errs(leaving).join("\n")).toMatch(/a fork edge may not leave a subgraph node/);

    const cond = condN("c", { routes: [{ name: "again", description: "d" }, { name: "done", description: "d" }] }, ["x.md"]);
    const looped = mkGraph(
      [node("a", [], ["a.md"]), sg("sub", child([node("leaf", [], ["x.md"])]), ["leaf"],
        { input: { files: ["a.md"] }, output: { files: ["x.md"], summary: true } }),
        cond, node("sink", [], ["sink.md"])],
      [mkEdge("a", "sub"), mkEdge("sub", "c"), route("c", "sub", "again"), route("c", "sink", "done")],
    );
    expect(errs(looped).join("\n")).toMatch(/a back edge may not start or end on a subgraph node/);
  });

  it("allows a condition to take an incoming edge from a subgraph, but not a route edge out of one", () => {
    const c = child([node("leaf", [], ["x.md"])]);
    const ok = mkGraph(
      [node("a", [], ["a.md"]), sg("sub", c, ["leaf"], { input: { files: ["a.md"] }, output: { files: ["x.md"], summary: true } }),
        condN("c", { routes: [{ name: "one", description: "d" }, { name: "two", description: "d" }] }, ["x.md"]),
        node("s1", [], ["s1.md"]), node("s2", [], ["s2.md"])],
      [mkEdge("a", "sub"), mkEdge("sub", "c"), route("c", "s1", "one"), route("c", "s2", "two")],
    );
    expect(errs(ok)).toEqual([]);

    const routed: Graph = {
      name: "t", goal: "g", version: 1,
      nodes: [sg("sub", c, ["leaf"], { output: { files: ["x.md"], summary: true } }), node("q", ["x.md"], ["q.md"])],
      edges: [{ from: "sub", to: "q", label: "x", route: "r" }],
    };
    expect(errs(routed).join("\n")).toMatch(/route is only allowed on edges leaving a condition node/);
  });

  it("caps nesting depth at 3", () => {
    let g: Graph = base([node("leaf", [], ["d.md"])], []);
    let exit = "leaf";
    for (let i = 0; i < 4; i++) {
      g = base([sg(`s${i}`, g, [exit], { output: { files: ["d.md"], summary: true } })], []);
      exit = `s${i}`;
    }
    expect(errs(g).join("\n")).toMatch(/at most 3 levels deep/);
  });

  it("caps expanded nodes, qualified id length and rejects flattened-id collisions", () => {
    const chainNodes = Array.from({ length: 151 }, (_, i) => node(`n${i}`, i ? [`f${i - 1}.md`] : [], [`f${i}.md`]));
    const chainEdges = Array.from({ length: 150 }, (_, i) => [`n${i}`, `n${i + 1}`] as [string, string]);
    const big = base([sg("sub", child(chainNodes, chainEdges), ["n150"], { output: { files: ["f150.md"], summary: true } })], []);
    expect(errs(big).join("\n")).toMatch(/at most 150 nodes/);

    const long = "a".repeat(60);
    const longId = base([sg("sub", child([node(long, [], ["x.md"])]), [long], { output: { files: ["x.md"], summary: true } })], []);
    expect(errs(longId).join("\n")).toMatch(/at most 63 characters/);

    const collide = base([
      node("sub--leaf", [], ["y.md"]),
      sg("sub", child([node("leaf", [], ["x.md"])]), ["leaf"], { output: { files: ["x.md"], summary: true } }),
    ], []);
    expect(errs(collide).join("\n")).toMatch(/appears twice after flattening/);
  });

  it("caps the serialized child size", () => {
    const huge = child([{ ...node("leaf", [], ["x.md"]), prompt: "x".repeat(SUBGRAPH_MAX_BYTES) }]);
    const g = base([sg("sub", huge, ["leaf"], { output: { files: ["x.md"], summary: true } })], []);
    expect(errs(g).join("\n")).toMatch(/at most 256 KB serialized/);
  });

  it("caps expanded edges while expanding, not after the entry x exit product", () => {
    const many = (p: string): Graph => child(Array.from({ length: 70 }, (_, i) => node(`${p}${i}`, [], [`${p}${i}.md`])));
    const a = many("a"), b = many("b");
    const g = base([
      sg("sa", a, a.nodes.map((n) => n.id), { output: { files: a.nodes.map((n) => `${n.id}.md`), summary: true } }),
      sg("sb", b, b.nodes.map((n) => n.id), { output: { files: b.nodes.map((n) => `${n.id}.md`), summary: true } }),
    ], [["sa", "sb"]]);
    expect(errs(g).join("\n")).toMatch(/at most 1200 edges/);
  });
});
