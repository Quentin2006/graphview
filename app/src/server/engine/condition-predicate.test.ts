// Deterministic condition predicates: pure evaluation, no engine.
import { describe, expect, it } from "vitest";
import { isPredicateCondition, jsonAt, predicateRoute } from "./condition.ts";
import type { ConditionRoute, GraphNode } from "../../shared/types.ts";

const condition = (routes: ConditionRoute[], extra: { default?: string } = {}): GraphNode => ({
  id: "check", title: "check", kind: "condition", prompt: "",
  input: { files: [] }, output: { files: [], summary: true },
  condition: { routes, ...extra },
});
const evidence = (over: Partial<{ exitCodes: Array<number | null>; text: string; json: unknown }> = {}) => ({
  exitCodes: over.exitCodes ?? [0],
  text: over.text ?? "exit 0\nSTATUS=ok",
  json: () => over.json,
});

describe("jsonAt", () => {
  it("walks dot segments and array indexes", () => {
    expect(jsonAt({ a: { b: [{ c: 7 }] } }, "a.b[0].c")).toBe(7);
    expect(jsonAt({ a: [1, 2] }, "a[1]")).toBe(2);
    expect(jsonAt({ a: 1 }, "a.b")).toBeUndefined();
    expect(jsonAt({ a: 1 }, "missing")).toBeUndefined();
    expect(jsonAt(null, "a")).toBeUndefined();
  });

  it("does not walk inherited object keys", () => {
    expect(jsonAt({}, "toString")).toBeUndefined();
    expect(jsonAt({}, "__proto__")).toBeUndefined();
    expect(jsonAt({}, "constructor")).toBeUndefined();
    expect(jsonAt({ toString: "own" }, "toString")).toBe("own");
  });
});

describe("predicate conditions", () => {
  it("is deterministic only when every route has a predicate", () => {
    expect(isPredicateCondition(condition([
      { name: "a", description: "", when: { exitCode: 0 } },
      { name: "b", description: "", when: { exitCode: 1 } },
    ]))).toBe(true);
    expect(isPredicateCondition(condition([
      { name: "a", description: "", when: { exitCode: 0 } },
      { name: "b", description: "" },
    ]))).toBe(false);
    expect(isPredicateCondition({ ...condition([]), kind: "agent" })).toBe(false);
  });

  it("routes on exit code, regex and JSON in declaration order", () => {
    const node = condition([
      { name: "tests-failed", description: "", when: { json: { file: "result.json", path: "tests[0].ok", equals: false } } },
      { name: "ok", description: "", when: { exitCode: 0, matches: "STATUS=ok", json: { file: "result.json", path: "status", equals: "ok" } } },
      { name: "other", description: "", when: { matches: "." } },
    ]);
    const json = { status: "ok", tests: [{ ok: true }] };
    expect(predicateRoute(node, evidence({ json }))).toMatchObject({ route: "ok" });
    expect(predicateRoute(node, evidence({ json: { status: "bad", tests: [{ ok: false }] } }))).toMatchObject({ route: "tests-failed" });
    expect(predicateRoute(node, evidence({ json: { status: "bad", tests: [] }, text: "anything" }))).toMatchObject({ route: "other" });
  });

  it("ands fields, matches any upstream exit code and falls back to the default", () => {
    const node = condition([{ name: "hit", description: "", when: { exitCode: 3, matches: "boom" } }], { default: "fallback" });
    expect(predicateRoute(node, evidence({ exitCodes: [0, 3], text: "boom happened" }))).toMatchObject({ route: "hit" });
    expect(predicateRoute(node, evidence({ exitCodes: [3], text: "quiet" }))).toMatchObject({ route: "fallback" });
    expect(predicateRoute(condition([{ name: "hit", description: "", when: { exitCode: 3 } }]), evidence({ exitCodes: [0] })))
      .toMatchObject({ route: null });
  });

  it("treats an omitted json equals as a truthy check and a bad regex as no match", () => {
    const node = condition([{ name: "hit", description: "", when: { json: { file: "r.json", path: "ok" } } }]);
    expect(predicateRoute(node, evidence({ json: { ok: true } }))).toMatchObject({ route: "hit" });
    expect(predicateRoute(node, evidence({ json: { ok: false } }))).toMatchObject({ route: null });
    const bad = condition([{ name: "x", description: "", when: { matches: "(" } }, { name: "y", description: "", when: { matches: "." } }]);
    expect(predicateRoute(bad, evidence({ text: "anything" }))).toMatchObject({ route: "y" });
  });

  it("compares json equals structurally, ignoring object key order", () => {
    const node = condition([{ name: "hit", description: "", when: { json: { file: "r.json", path: "v", equals: { a: 1, b: [2, { c: 3 }] } } } }]);
    expect(predicateRoute(node, evidence({ json: { v: { b: [2, { c: 3 }], a: 1 } } }))).toMatchObject({ route: "hit" });
    expect(predicateRoute(node, evidence({ json: { v: { a: 1, b: [2, { c: 4 }] } } }))).toMatchObject({ route: null });
    expect(predicateRoute(node, evidence({ json: { v: { a: 1, b: [2, { c: 3 }], d: 4 } } }))).toMatchObject({ route: null });
    expect(predicateRoute(node, evidence({ json: { v: [1, 2] } }))).toMatchObject({ route: null });
  });

  it("bounds catastrophic regex backtracking", () => {
    const node = condition([
      { name: "evil", description: "", when: { matches: "(a+)+$" } },
      { name: "fallback", description: "", when: { matches: "b" } },
    ]);
    const started = Date.now();
    expect(predicateRoute(node, evidence({ text: `${"a".repeat(50_000)}b` }))).toMatchObject({ route: "fallback" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("rejects stacked quantifiers measured in review", () => {
    const node = condition([
      { name: "evil", description: "", when: { matches: "a*a*a*b" } },
      { name: "dots", description: "", when: { matches: ".*.*=" } },
      { name: "fallback", description: "", when: { matches: "a" } },
    ]);
    const started = Date.now();
    expect(predicateRoute(node, evidence({ text: "a".repeat(100_000) }))).toMatchObject({ route: "fallback" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("hard-bounds a pattern that slips past the guard", () => {
    const node = condition([
      { name: "evil", description: "", when: { matches: "a*b*a*b*a*b*a*b*a*b*c" } },
      { name: "fallback", description: "", when: { matches: "a" } },
    ]);
    const started = Date.now();
    expect(predicateRoute(node, evidence({ text: "a".repeat(100_000) }))).toMatchObject({ route: "fallback" });
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
