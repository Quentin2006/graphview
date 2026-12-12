import { describe, expect, it } from "vitest";
import { extKindId, extToolName, kindRegistryFromManifests, parseExtKind, validateConfigSchema, validateConfigValue, validateExtensionManifest, type ConfigSchema, type ExtensionManifest, type KindDefinition } from "./extensions.ts";
import { loadGraph, validateGraph, type ValidateOptions } from "./validate.ts";
import type { Graph, GraphEdge, GraphNode } from "./types.ts";

const node = (id: string, patch: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: "p", input: { files: [] }, output: { files: [`${id}.md`], summary: true }, ...patch,
});
const edge = (from: string, to: string, route?: string): GraphEdge => ({ from, to, label: "x", ...(route ? { route } : {}) });
const fork = (from: string, to: string): GraphEdge => ({ from, to, label: "x", fork: true });
const graph = (nodes: GraphNode[], edges: GraphEdge[]): Graph => ({ name: "t", goal: "g", version: 1, nodes, edges });
const errs = (g: unknown, opts?: ValidateOptions) => {
  const r = validateGraph(g, opts);
  return r.ok ? [] : r.errors;
};
const opts = (defs: Array<[string, KindDefinition]>): ValidateOptions => ({ kinds: new Map(defs) });

describe("extension kind ids", () => {
  it("builds and parses namespaced ids", () => {
    expect(extKindId("lint-tools", "lint")).toBe("ext:lint-tools:lint");
    expect(parseExtKind("ext:lint-tools:lint")).toEqual({ extId: "lint-tools", kindName: "lint" });
    expect(extToolName("lint-tools", "lint_run")).toBe("ext.lint-tools.lint_run");
  });
  it("rejects malformed ids", () => {
    for (const bad of ["agent", "ext:", "ext:x", "ext::x", "ext:x:", "ext:Bad:x", "ext:x:Bad", "ext:x:y:z"])
      expect(parseExtKind(bad), bad).toBeNull();
  });
});

describe("config schema subset", () => {
  const schema: ConfigSchema = {
    type: "object",
    properties: {
      scope: { type: "string", enum: ["all", "changed"], default: "all" },
      count: { type: "integer", minimum: 1, maximum: 5 },
      tag: { type: "string", pattern: "^[a-z]+$" },
      files: { type: "string[]", maxItems: 2 },
    },
    required: ["scope"],
    additionalProperties: false,
  };

  it("lints a supported schema and rejects keywords outside the subset", () => {
    expect(validateConfigSchema(schema)).toEqual([]);
    expect(validateConfigSchema({ type: "object", properties: { x: { type: "string", oneOf: [] } } }).join()).toMatch(/unknown keyword "oneOf"/);
    expect(validateConfigSchema({ type: "array" }).join()).toMatch(/type must be "object"/);
    expect(validateConfigSchema({ type: "object", properties: { x: { type: "string", pattern: "[" } } }).join()).toMatch(/not a valid regular expression/);
    expect(validateConfigSchema({ type: "object", properties: { x: { type: "string", default: 3 } } }).join()).toMatch(/default must be a string/);
    expect(validateConfigSchema({ type: "object", required: ["missing"] }).join()).toMatch(/unknown property "missing"/);
  });

  it("checks values: required, types, enum, range, pattern, items and extra keys", () => {
    expect(validateConfigValue(schema, { scope: "all" })).toEqual([]);
    expect(validateConfigValue(schema, {})).toEqual(['config: missing required "scope"']);
    expect(validateConfigValue(schema, { scope: "nope" }).join()).toMatch(/must be one of "all", "changed"/);
    expect(validateConfigValue(schema, { scope: "all", count: 9 }).join()).toMatch(/at most 5/);
    expect(validateConfigValue(schema, { scope: "all", count: 1.5 }).join()).toMatch(/must be an integer/);
    expect(validateConfigValue(schema, { scope: "all", tag: "AB" }).join()).toMatch(/must match \^\[a-z\]\+\$/);
    expect(validateConfigValue(schema, { scope: "all", files: ["a", "b", "c"] }).join()).toMatch(/at most 2 items/);
    expect(validateConfigValue(schema, { scope: "all", extra: true }).join()).toMatch(/unknown field "extra"/);
    expect(validateConfigValue(undefined, { a: 1 }).join()).toMatch(/not accepted/);
  });

  it("never walks the prototype chain and rejects dangerous keys", () => {
    const closed: ConfigSchema = { type: "object", properties: { scope: { type: "string" } }, additionalProperties: false };
    const value = JSON.parse('{"__proto__":{"polluted":true},"constructor":1,"prototype":2}');
    const errors = validateConfigValue(closed, value).join();
    for (const k of ["__proto__", "constructor", "prototype"]) expect(errors).toMatch(new RegExp(`field "${k}" is not allowed`));
    // required is satisfied only by an own property, not by Object.prototype
    expect(validateConfigValue({ type: "object", required: ["constructor"] }, {}).join()).toMatch(/missing required "constructor"/);
    expect(validateConfigSchema({ type: "object", properties: JSON.parse('{"__proto__":{"type":"string"}}') }).join()).toMatch(/"__proto__" is not an allowed property name/);
  });
});

describe("manifest validation", () => {
  const manifest = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
    apiVersion: 1, id: "lint-tools", version: "1.2.0", title: "Lint Tools",
    kinds: [{ name: "lint", base: "agent", label: "Lint check", configSchema: { type: "object", properties: { scope: { type: "string" } } }, tools: ["lint_run"], capabilities: { branchRoot: true } }],
    tools: [{ name: "lint_run", description: "Run the linter.", argv: ["node", "lint.mjs"], result: "text", timeoutSec: 120 }],
    ...patch,
  });
  const errors = (raw: unknown) => {
    const r = validateExtensionManifest(raw);
    return r.ok ? [] : r.errors;
  };

  it("accepts a well-formed manifest", () => {
    const r = validateExtensionManifest(manifest());
    expect(r.ok).toBe(true);
    expect(r.ok && r.manifest.id).toBe("lint-tools");
  });

  it("rejects reserved and duplicate names", () => {
    expect(errors(manifest({ kinds: [{ name: "agent", base: "agent" }] })).join()).toMatch(/reserved/);
    expect(errors(manifest({ tools: [{ name: "bash", description: "x", argv: ["x"] }] })).join()).toMatch(/reserved/);
    expect(errors(manifest({ kinds: [{ name: "k", base: "agent" }, { name: "k", base: "agent" }] })).join()).toMatch(/duplicate/);
  });

  it("rejects unknown or base-mismatched capabilities", () => {
    expect(errors(manifest({ kinds: [{ name: "k", base: "agent", capabilities: { teleport: true } }] })).join()).toMatch(/unknown capability/);
    expect(errors(manifest({ kinds: [{ name: "k", base: "condition", capabilities: { branchRoot: true } }] })).join()).toMatch(/branchRoot is only allowed/);
    expect(errors(manifest({ kinds: [{ name: "k", base: "agent", capabilities: { routes: true } }] })).join()).toMatch(/routes is only allowed/);
  });

  it("rejects argv that escapes the extension directory", () => {
    expect(errors(manifest({ tools: [{ name: "t", description: "x", argv: ["/usr/bin/node"] }] })).join()).toMatch(/relative to the extension directory/);
    expect(errors(manifest({ tools: [{ name: "t", description: "x", argv: ["node", "../escape.mjs"] }] })).join()).toMatch(/"\.\." segment/);
  });

  it("rejects a kind tool that the manifest does not declare, a bad schema and an empty manifest", () => {
    expect(errors(manifest({ kinds: [{ name: "k", base: "agent", tools: ["ghost"] }] })).join()).toMatch(/"ghost" is not a tool declared/);
    expect(errors(manifest({ kinds: [{ name: "k", base: "agent", configSchema: { type: "object", properties: { x: { type: "object" } } } }] })).join()).toMatch(/configSchema properties\.x\.type/);
    expect(errors({ apiVersion: 1, id: "x", version: "1" }).join()).toMatch(/at least one kind or tool/);
  });
});

describe("extension kinds in validateGraph", () => {
  it("rejects an ext kind when no registry knows it", () => {
    const g = graph([node("a", { kind: "ext:demo:worker" as GraphNode["kind"] })], []);
    expect(errs(g).join()).toMatch(/kind "ext:demo:worker" is not an installed extension kind/);
  });

  it("accepts an ext agent kind and lets it be a fork root by default", () => {
    const o = opts([["ext:demo:worker", { base: "agent" }]]);
    expect(errs(graph([node("a"), node("b1", { kind: "ext:demo:worker", input: { files: ["a.md"] } }), node("b2", { input: { files: ["a.md"] } }), node("j", { kind: "join", prompt: "", output: { files: [], summary: true }, join: { mode: "merge-all" }, input: { files: ["b1.md", "b2.md"] } })],
      [fork("a", "b1"), fork("a", "b2"), edge("b1", "j"), edge("b2", "j")]), o)).toEqual([]);
  });

  it("rejects race on an extension agent kind", () => {
    const o = opts([["ext:demo:worker", { base: "agent" }]]);
    const g = graph(
      [node("a"), node("w", { kind: "ext:demo:worker", race: 2, input: { files: ["a.md"] } })],
      [edge("a", "w")],
    );
    expect(errs(g, o).join()).toMatch(/race is only allowed on agent nodes \(kind is "ext:demo:worker"\)/);
  });

  it("honours branchRoot false and routes false", () => {
    const restricted = opts([["ext:demo:worker", { base: "agent", capabilities: { branchRoot: false } }]]);
    const g = graph([node("a"), node("b1", { kind: "ext:demo:worker", input: { files: ["a.md"] } }), node("b2", { input: { files: ["a.md"] } }), node("j", { kind: "join", prompt: "", output: { files: [], summary: true }, join: { mode: "merge-all" }, input: { files: ["b1.md", "b2.md"] } })],
      [fork("a", "b1"), fork("a", "b2"), edge("b1", "j"), edge("b2", "j")]);
    expect(errs(g, restricted).join()).toMatch(/is a branch root but kind "ext:demo:worker" does not allow it/);

    const cond = opts([["ext:demo:gate", { base: "condition", capabilities: { routes: false } }]]);
    const h = graph([
      node("a"), node("gate", { kind: "ext:demo:gate", prompt: "", output: { files: [], summary: true }, condition: { routes: [{ name: "yes", description: "d" }, { name: "no", description: "d" }] } }),
      node("b", { input: { files: ["a.md"] } }),
    ], [edge("a", "gate"), edge("gate", "b", "yes")]);
    expect(errs(h, cond).join()).toMatch(/does not allow routes/);
  });

  it("accepts an ext condition with routes and a back-edge loop", () => {
    const o = opts([["ext:demo:gate", { base: "condition", capabilities: { routes: true } }]]);
    const g = graph([
      node("test", { output: { files: ["report.txt"], summary: true } }),
      node("gate", { kind: "ext:demo:gate", prompt: "", input: { files: ["report.txt"] }, output: { files: [], summary: true }, condition: { routes: [{ name: "pass", description: "d" }, { name: "retry", description: "d" }] } }),
      node("done"),
    ], [edge("test", "gate"), edge("gate", "done", "pass"), edge("gate", "test", "retry")]);
    expect(errs(g, o)).toEqual([]);
    expect(errs(g).join()).toMatch(/cycle detected|kind .* is not an installed/);
  });

  it("validates config against the kind schema and names the field", () => {
    const o = opts([["ext:demo:worker", { base: "agent", configSchema: { type: "object", properties: { scope: { type: "string", enum: ["all", "changed"] } }, required: ["scope"], additionalProperties: false } }]]);
    const kind = "ext:demo:worker" as GraphNode["kind"];
    expect(errs(graph([node("a", { kind, config: { scope: "all" } })], []), o)).toEqual([]);
    expect(errs(graph([node("a", { kind, config: { scope: "bad" } })], []), o).join()).toMatch(/node "a": config\.scope must be one of "all", "changed"/);
    expect(errs(graph([node("a", { kind, config: { other: 1 } })], []), o).join()).toMatch(/missing required "scope"|unknown field "other"/);
    expect(errs(graph([node("a", { config: { scope: "all" } })], []), o).join()).toMatch(/config is only allowed on extension kinds/);
    expect(errs(graph([node("a", { kind, config: { big: "x".repeat(9000) } })], []), o).join()).toMatch(/at most 8 KB/);
  });
});

describe("kindRegistryFromManifests", () => {
  it("maps every declared kind to its base", () => {
    const m: ExtensionManifest = { apiVersion: 1, id: "demo", version: "1", kinds: [{ name: "worker", base: "agent" }, { name: "gate", base: "condition", capabilities: { routes: true } }] };
    const r = kindRegistryFromManifests([m]);
    expect([...r.keys()]).toEqual(["ext:demo:worker", "ext:demo:gate"]);
    expect(r.get("ext:demo:gate")?.base).toBe("condition");
  });
});

describe("loadGraph extension flag", () => {
  const g = (kind = "ext:demo:worker", pin: { id: string; version: string; digest: string } | null = { id: "demo", version: "1", digest: "abc" }) => ({
    name: "t", goal: "g", version: 1,
    nodes: [{ id: "a", title: "a", prompt: "p", input: { files: [] }, output: { files: ["a.md"], summary: true }, kind }],
    edges: [],
    ...(pin ? { extensions: [pin] } : {}),
  });

  it("flags an unpinned, unavailable or changed extension and accepts a matching one", () => {
    expect(loadGraph(g("ext:demo:worker", null)).legacy).toMatch(/not pinned/);
    expect(loadGraph(g(), { extensions: [{ id: "other", digest: "abc" }] }).legacy).toMatch(/not installed or enabled/);
    expect(loadGraph(g(), { extensions: [{ id: "demo", digest: "different" }] }).legacy).toMatch(/changed since this graph was applied/);
    // Fail closed: a pinned extension whose installed copy has no digest cannot be verified.
    expect(loadGraph(g(), { extensions: [{ id: "demo" }] }).legacy).toMatch(/has no digest, so this graph's pin cannot be verified/);
    expect(loadGraph(g(), { extensions: [{ id: "demo", digest: "abc" }] }).legacy).toBeUndefined();
    // Fail closed: no availability list means no extension is available to the run.
    expect(loadGraph(g()).legacy).toMatch(/not installed or enabled/);
    expect(loadGraph(g("agent")).legacy).toBeUndefined();
  });
});
