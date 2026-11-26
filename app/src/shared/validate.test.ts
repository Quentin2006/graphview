import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { covers, overlaps, validateGraph } from "./validate.ts";
import type { Graph, GraphNode } from "./types.ts";

const node = (id: string, input: string[], output: string[]): GraphNode => ({
  id, title: id, prompt: "p", input: { files: input }, output: { files: output, summary: true }, checkpoint: false,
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
