import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { analyzeWorkspaces, covers, effectiveMaxAttempts, nodeKind, overlaps, validateGraph } from "./validate.ts";
import type { Graph, GraphNode } from "./types.ts";

const node = (id: string, input: string[], output: string[]): GraphNode => ({
  id, title: id, prompt: "p", input: { files: input }, output: { files: output, summary: true },
});
const base = (nodes: GraphNode[], edges: [string, string][]): Graph => ({
  name: "t", goal: "g", version: 1, parallelCap: 3, nodes,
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
    expect(errs(g)).toEqual(['node "b": input "missing.md" is not produced by any upstream node']);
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
const cmdN = (id: string, command: string, input: string[] = [], output: string[] = []): GraphNode => ({
  id, title: id, prompt: "", input: { files: input }, output: { files: output, summary: true }, kind: "command", command,
});
const mileN = (id: string, input: string[], milestone?: any, outputs: string[] = []): GraphNode => ({
  id, title: id, prompt: "", input: { files: input }, output: { files: outputs, summary: true }, kind: "milestone", milestone,
});
/** Two-branch fork: a -> b1, a -> b2 -> join j. */
const fork2 = (extraNodes: GraphNode[] = [], extraEdges: { from: string; to: string; label: string; fork?: boolean }[] = [], j: GraphNode = joinN("j", ["b1.md", "b2.md"], { mode: "merge-all" })): Graph => ({
  name: "t", goal: "g", version: 1, parallelCap: 3,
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
      name: "t", goal: "g", version: 1, parallelCap: 3,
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
      name: "t", goal: "g", version: 1, parallelCap: 4,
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

  it("accepts a command branch root and command nodes with no outputs", () => {
    const g = fork2();
    g.nodes[1] = cmdN("b1", "npm test", ["a.md"]);
    g.nodes[3]!.input.files = ["b2.md"];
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
      name: "t", goal: "g", version: 1, parallelCap: 4,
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
    expect(errs(g).join("\n")).toMatch(/no join/);
  });

  it("rejects a milestone in a branch", () => {
    const g = fork2([mileN("m", ["b1.md"])], [ed("b1", "m")]);
    const got = errs(g).join("\n");
    expect(got).toMatch(/not an ancestor of join|milestone must be in workspace "main"|can run in parallel/);
  });

  it("accepts both milestone scopes and rejects other values and unknown milestone fields", () => {
    for (const scope of ["graph", "working-tree"]) {
      const g = base([withKind(node("m", [], []), { kind: "milestone", milestone: { scope } } as any)], []);
      expect(errs(g)).toEqual([]);
    }
    const bad = base([withKind(node("m", [], []), { kind: "milestone", milestone: { scope: "repo" } } as any)], []);
    expect(errs(bad).join("\n")).toMatch(/milestone.scope must be "graph" or "working-tree"/);
    const unknown = base([withKind(node("m", [], []), { kind: "milestone", milestone: { scope: "graph", extra: 1 } } as any)], []);
    expect(errs(unknown).join("\n")).toMatch(/unknown field "extra" in milestone/);
  });

  it("rejects a milestone with outputs or check", () => {
    const g = base([withKind(node("m", [], []), { kind: "milestone", milestone: {} })], []);
    g.nodes[0]!.output.check = "echo x";
    expect(errs(g).join("\n")).toMatch(/check is not allowed on milestone/);
    const h = base([withKind(node("m", [], ["m.md"]), { kind: "milestone", milestone: {} })], []);
    expect(errs(h).join("\n")).toMatch(/milestone output.files must be \[\]/);
  });

  it("rejects a command without a command or with a model", () => {
    const g = base([withKind(node("c", [], []), { kind: "command" })], []);
    expect(errs(g).join("\n")).toMatch(/command must be a non-empty string/);
    const h = base([withKind(node("c", [], []), { kind: "command", command: "echo x", model: "gpt" })], []);
    expect(errs(h).join("\n")).toMatch(/model is not allowed on command/);
    const i = base([withKind(node("c", [], []), { kind: "command", command: "echo x", timeoutSec: 3601 })], []);
    expect(errs(i).join("\n")).toMatch(/timeoutSec must be a number between 1 and 3600/);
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
      ["agent", { command: "echo x" }, /"command" is only allowed on command nodes/],
      ["agent", { join: { mode: "merge-all" } }, /"join" is only allowed on join nodes/],
      ["agent", { milestone: {} }, /"milestone" is only allowed on milestone nodes/],
      ["agent", { timeoutSec: 5 }, /"timeoutSec" is only allowed on command nodes/],
      ["milestone", { maxAttempts: 2, milestone: {} }, /maxAttempts is not allowed on milestone/],
      ["milestone", { model: "m", milestone: {} }, /model is not allowed on milestone/],
      ["join", { command: "x", join: { mode: "merge-all" } }, /"command" is only allowed on command nodes/],
    ];
    for (const [kind, patch, re] of cases) {
      const n = withKind(node("n", [], ["n.md"]), { kind: kind as GraphNode["kind"], ...patch });
      if (kind === "milestone") n.output.files = [];
      const got = errs(base([n], [])).join("\n");
      expect(got, JSON.stringify([kind, patch])).toMatch(re);
    }
    const cmdTimeout = errs(base([withKind(node("c", [], []), { kind: "command", command: "echo x", timeoutSec: 5 })], []));
    expect(cmdTimeout).toEqual([]);
  });

  it("rejects timeoutSec and maxAttempts out of range", () => {
    for (const m of [0, 6, 1.5, "2"]) {
      const n = withKind(node("n", [], ["n.md"]), { maxAttempts: m as number });
      expect(errs(base([n], [])).join("\n"), `maxAttempts ${m}`).toMatch(/maxAttempts must be an integer between 1 and 5/);
    }
    for (const t of [0, 3601]) {
      const n = withKind(node("n", [], []), { kind: "command", command: "x", timeoutSec: t });
      expect(errs(base([n], [])).join("\n"), `timeoutSec ${t}`).toMatch(/timeoutSec must be a number between 1 and 3600/);
    }
  });

  it("rejects overlap between a branch node and an outside parallel node", () => {
    const g = fork2([node("outside", [], ["shared/x.ts"])]);
    g.nodes[1]!.output.files = ["shared/**"];
    expect(errs(g).join("\n")).toMatch(/"b1" and "outside" can run in parallel/);
  });

  it("allows overlap between nested branches of one group at any depth", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, parallelCap: 4,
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
      name: "t", goal: "g", version: 1, parallelCap: 4,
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

  it("allows a join with outputs consumed after it, and validates command outputs", () => {
    const g = fork2([node("after", ["j.md"], ["after.md"]), cmdN("cmd", "npm test", ["j.md"], ["report.txt"])]);
    g.nodes[3]!.output.files = ["j.md"];
    g.edges.push(ed("j", "after"), ed("j", "cmd"));
    expect(errs(g)).toEqual([]);
  });
});

describe("nodeKind and analyzeWorkspaces", () => {
  it("nodeKind defaults to agent", () => {
    expect(nodeKind(node("a", [], ["a.md"]))).toBe("agent");
    expect(nodeKind(cmdN("c", "x"))).toBe("command");
  });

  it("effectiveMaxAttempts defaults to 5 for agent/join and 1 for command/milestone", () => {
    expect(effectiveMaxAttempts(node("a", [], ["a.md"]))).toBe(5);
    expect(effectiveMaxAttempts(joinN("j", [], { mode: "merge-all" }))).toBe(5);
    expect(effectiveMaxAttempts(cmdN("c", "x"))).toBe(1);
    expect(effectiveMaxAttempts(mileN("m", []))).toBe(1);
    expect(effectiveMaxAttempts({ ...node("a", [], ["a.md"]), maxAttempts: 2 })).toBe(2);
    expect(effectiveMaxAttempts({ ...cmdN("c", "x"), maxAttempts: 4 })).toBe(4);
  });

  it("analyzeWorkspaces reports main, branch workspaces, groups and members", () => {
    const g: Graph = {
      name: "t", goal: "g", version: 1, parallelCap: 4,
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
