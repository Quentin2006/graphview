import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { checkShape, validateGraph } from "./validate.ts";
import { RUN_SETTINGS_KEYS } from "./settings.ts";

// Guards docs/schemas/{graph,hooks}.schema.json against rotting away from
// validate.ts / hooks.ts. No new dependency: a tiny structural checker for the
// subset of JSON Schema those files use (type/required/properties/items/enum/
// const/pattern/min/maxItems/minLength/minimum/exclusiveMinimum/anyOf/allOf/
// if-then/not/$ref, boolean schemas). Graph-wide rules (cycles, dangling
// edges, upstream provenance, ...) are validateGraph's job and tested there.

type Schema = Record<string, any> | boolean;
const load = (p: string) =>
  JSON.parse(readFileSync(new URL(`../../../docs/schemas/${p}`, import.meta.url), "utf8")) as Schema & Record<string, any>;
const graphSchema = load("graph.schema.json");
const hooksSchema = load("hooks.schema.json");
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");

function resolveRef(root: any, ref: string): Schema {
  let cur: any = root;
  for (const seg of ref.replace(/^#\//, "").split("/")) cur = cur?.[seg];
  return cur as Schema;
}
function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}
function check(s: Schema, v: unknown, root: any, at = "$"): string[] {
  if (s === false) return [`${at}: forbidden`];
  if (s === true) return [];
  const errs: string[] = [];
  const bad = (m: string) => errs.push(`${at}: ${m}`);
  if (typeof s.$ref === "string") return check(resolveRef(root, s.$ref), v, root, at);
  if (s.const !== undefined && JSON.stringify(v) !== JSON.stringify(s.const)) bad(`expected ${JSON.stringify(s.const)}`);
  if (Array.isArray(s.enum) && !s.enum.some((e) => JSON.stringify(e) === JSON.stringify(v))) bad(`not in enum ${JSON.stringify(s.enum)}`);
  if (s.type !== undefined) {
    const types = Array.isArray(s.type) ? s.type : [s.type];
    const ok = types.some((t) => t === "number" ? typeof v === "number" : typeOf(v) === t);
    if (!ok) return [`${at}: expected ${types.join("|")}, got ${typeOf(v)}`];
  }
  if (typeof v === "string") {
    if (s.minLength !== undefined && v.length < s.minLength) bad(`shorter than minLength ${s.minLength}`);
    if (typeof s.pattern === "string" && !new RegExp(s.pattern).test(v)) bad(`does not match ${s.pattern}`);
  }
  if (typeof v === "number") {
    if (s.minimum !== undefined && v < s.minimum) bad(`below minimum ${s.minimum}`);
    if (s.exclusiveMinimum !== undefined && v <= s.exclusiveMinimum) bad(`not above ${s.exclusiveMinimum}`);
  }
  if (Array.isArray(v)) {
    if (s.minItems !== undefined && v.length < s.minItems) bad(`fewer than minItems ${s.minItems}`);
    if (s.maxItems !== undefined && v.length > s.maxItems) bad(`more than maxItems ${s.maxItems}`);
    if (s.items) for (const [i, item] of v.entries()) errs.push(...check(s.items as Schema, item, root, `${at}[${i}]`));
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const o = v as Record<string, unknown>;
    for (const k of s.required ?? []) if (!(k in o)) bad(`missing required "${k}"`);
    if (s.propertyNames !== undefined) for (const k of Object.keys(o)) errs.push(...check(s.propertyNames as Schema, k, root, `${at}.${k}`));
    const props = (s.properties ?? {}) as Record<string, Schema>;
    for (const [k, sub] of Object.entries(props)) if (k in o) errs.push(...check(sub, o[k], root, `${at}.${k}`));
    if (s.additionalProperties === false)
      for (const k of Object.keys(o)) if (!(k in props)) bad(`unknown field "${k}"`);
    else if (s.additionalProperties && typeof s.additionalProperties === "object")
      for (const k of Object.keys(o)) if (!(k in props)) errs.push(...check(s.additionalProperties as Schema, o[k], root, `${at}.${k}`));
  }
  if (Array.isArray(s.allOf)) for (const sub of s.allOf) errs.push(...check(sub as Schema, v, root, at));
  if (Array.isArray(s.anyOf) && !s.anyOf.some((sub) => !check(sub as Schema, v, root, at).length)) bad("matches no anyOf branch");
  if (s.not && !check(s.not as Schema, v, root, at).length) bad("matches forbidden schema");
  if (s.if !== undefined) {
    const then = !check(s.if as Schema, v, root, at).length;
    if (then && s.then) errs.push(...check(s.then as Schema, v, root, at));
    if (s.else && !then) errs.push(...check(s.else as Schema, v, root, at));
  }
  return errs;
}
const schemaErrs = (schema: any, v: unknown) => check(schema, v, schema);

const node = (over: Record<string, unknown>) => ({
  id: "a", title: "A", prompt: "do it", input: { files: [] },
  output: { files: ["a.md"], summary: true }, ...over,
});
const allKindsGraph = {
  $schema: "../../docs/schemas/graph.schema.json",
  name: "demo", goal: "ship it", version: 1,
  nodes: [
    node({ id: "start" }),
    node({ id: "gate", kind: "condition", prompt: "", input: { files: ["a.md"] },
      output: { files: [], summary: true },
      condition: { routes: [{ name: "yes-route", description: "yes" }, { name: "no-route", description: "no" }], default: "yes-route" } }),
    node({ id: "left", input: { files: ["a.md"] }, output: { files: ["left.md"], summary: true }, mounts: [{ path: "/tmp/example-data", mode: "ro", why: "needs the example dataDir" }] }),
    node({ id: "right", input: { files: ["a.md"] }, output: { files: ["right.md"], summary: true } }),
    node({ id: "merge", kind: "join", prompt: "", input: { files: [] }, output: { files: [], summary: true }, join: { mode: "pick-one", pickBy: "agent", criteria: "smallest diff" } }),
    node({ id: "review", kind: "milestone", prompt: "", input: { files: [] }, output: { files: [], summary: true } }),
  ],
  edges: [
    { from: "start", to: "gate", label: "x" },
    { from: "gate", to: "left", label: "x", route: "yes-route" },
    { from: "gate", to: "right", label: "x", route: "no-route" },
    { from: "left", to: "merge", label: "x" },
    { from: "right", to: "merge", label: "x" },
    { from: "merge", to: "review", label: "x" },
  ],
};

describe("JSON schemas vs code", () => {
  it("are draft 2020-12 and parse", () => {
    for (const s of [graphSchema, hooksSchema]) expect(s.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  });

  it("graph schema lists exactly the node kinds in validate.ts/types.ts", () => {
    const kindSchema = graphSchema.$defs.node.properties.kind;
    const kinds = kindSchema.anyOf[0].enum;
    expect(kinds).toEqual(["agent", "condition", "join", "milestone", "subgraph"]);
    // Extension kinds stay permissive: namespaced ids are validated by parseExtKind, not enumerated here.
    expect(kindSchema.anyOf[1].pattern).toContain("^ext:");
    const validate = src("./validate.ts");
    for (const k of kinds) expect(validate).toContain(`"${k}"`);
    expect(src("./types.ts")).toContain(`export type NodeKind = ${kinds.map((k: string) => `"${k}"`).join(" | ")}`);
    expect(src("./validate.ts")).toContain('kind must be one of "agent", "condition", "join", "milestone", "subgraph"');
  });

  it("accepts an extension kind with config and a graph extension pin", () => {
    const g = {
      name: "t", goal: "g", version: 1,
      extensions: [{ id: "demo", version: "1.0.0", digest: "sha256:abc" }],
      nodes: [node({ id: "a", kind: "ext:demo:worker", config: { scope: "all" } })],
      edges: [],
    };
    expect(schemaErrs(graphSchema, g)).toEqual([]);
  });

  it("hooks schema lists exactly the events in hooks.ts", () => {
    const events = Object.keys(hooksSchema.properties.events.properties);
    const m = /export type HookEvent = ([^;]+);/.exec(src("../server/engine/hooks.ts"));
    expect(m).not.toBeNull();
    expect(events).toEqual([...m![1].matchAll(/"([^"]+)"/g)].map((x) => x[1]));
  });

  it("accepts a minimal valid graph (schema + validateGraph agree)", () => {
    const g = {
      name: "t", goal: "g", version: 1,
      nodes: [node({}), node({ id: "b", input: { files: ["a.md"] }, output: { files: ["b.md"], summary: true } })],
      edges: [{ from: "a", to: "b", label: "x" }],
    };
    expect(schemaErrs(graphSchema, g)).toEqual([]);
    expect(validateGraph(g).ok).toBe(true);
  });

  it("documents graph services like validate.ts", () => {
    const g = {
      name: "t", goal: "g", version: 1,
      services: [{ kind: "postgres", seed: "db/seed.sql" }, { kind: "redis" }],
      nodes: [node({})], edges: [],
    };
    expect(schemaErrs(graphSchema, g)).toEqual([]);
    expect(validateGraph(g).ok).toBe(true);
    expect(schemaErrs(graphSchema, { ...g, services: [{ kind: "mysql" }] }).length).toBeGreaterThan(0);
    expect(schemaErrs(graphSchema, { ...g, services: [{ kind: "redis", image: "x" }] }).length).toBeGreaterThan(0);
    expect(schemaErrs(graphSchema, { ...g, services: [{ kind: "redis" }, { kind: "postgres" }, { kind: "postgres" }] }).length).toBeGreaterThan(0);
  });

  it("accepts validator-optional forms: a join without join, and a condition with check: null", () => {
    // join optional in validate.ts (runtime defaults to merge-all); check:null allowed (only check != null is forbidden on conditions).
    const joinNoSpec = {
      name: "t", goal: "g", version: 1,
      nodes: [
        node({ id: "a" }),
        node({ id: "b1", input: { files: ["a.md"] }, output: { files: ["b1.md"], summary: true } }),
        node({ id: "b2", input: { files: ["a.md"] }, output: { files: ["b2.md"], summary: true } }),
        node({ id: "j", kind: "join", prompt: "", input: { files: ["b1.md", "b2.md"] }, output: { files: [], summary: true } }),
      ],
      edges: [
        { from: "a", to: "b1", label: "x", fork: true }, { from: "a", to: "b2", label: "x", fork: true },
        { from: "b1", to: "j", label: "x" }, { from: "b2", to: "j", label: "x" },
      ],
    };
    expect(schemaErrs(graphSchema, joinNoSpec)).toEqual([]);
    expect(validateGraph(joinNoSpec).ok).toBe(true);

    const condCheckNull = {
      name: "t", goal: "g", version: 1,
      nodes: [
        node({ id: "a" }),
        node({ id: "gate", kind: "condition", prompt: "", input: { files: [] },
          output: { files: [], summary: true, check: null },
          condition: { routes: [{ name: "yes-route", description: "yes" }, { name: "no-route", description: "no" }], default: "yes-route" } }),
      ],
      edges: [{ from: "a", to: "gate", label: "x" }],
    };
    expect(schemaErrs(graphSchema, condCheckNull)).toEqual([]);
    expect(validateGraph(condCheckNull).ok).toBe(true);
  });

  it("accepts one node of every kind structurally", () => {
    expect(schemaErrs(graphSchema, allKindsGraph)).toEqual([]);
    // The topology above is only a schema sample; conditions/forks have graph-wide
    // rules validateGraph owns. The mount path must be validator-safe too:
    expect(validateGraph(allKindsGraph).ok).toBe(false); // left/right are not fork branches feeding a join
  });

  it("agrees with the validator on which node kinds allow egress", () => {
    const child = { name: "child", goal: "g", version: 1, nodes: [node({ id: "leaf" })], edges: [] };
    const perKind: Record<string, Record<string, unknown>> = {
      agent: {},
      condition: { kind: "condition", prompt: "", output: { files: [], summary: true },
        condition: { routes: [{ name: "yes-route", description: "yes" }, { name: "no-route", description: "no" }], default: "yes-route" } },
      join: { kind: "join", prompt: "", output: { files: [], summary: true } },
      milestone: { kind: "milestone", prompt: "", output: { files: [], summary: true } },
      subgraph: { kind: "subgraph", prompt: "", output: { files: [], summary: true },
        subgraph: { graph: child, exits: [{ node: "leaf" }] } },
    };
    for (const [kind, over] of Object.entries(perKind)) {
      const g = { name: "t", goal: "g", version: 1, nodes: [node({ id: "n", ...over, egress: { mode: "open" } })], edges: [] };
      const allowed = kind === "agent" || kind === "join";
      const errs: string[] = [];
      const valOk = checkShape(g, errs);
      expect({ kind, schemaOk: schemaErrs(graphSchema, g).length === 0, valOk }).toEqual({ kind, schemaOk: allowed, valOk: allowed });
      if (!allowed) expect(errs.join("\n")).toMatch(/egress is only allowed on agent and join nodes/);
    }
  });

  it("rejects shape errors the validator also rejects", () => {
    const bad = structuredClone(allKindsGraph);
    bad.nodes[0].output.files = []; // agent with no outputs
    (bad.nodes[2] as any).join = { mode: "merge-all" }; // join spec on an agent
    ((bad.nodes[1] as any).condition.routes[0] as any).exitCodes = [0]; // removed route field
    expect(schemaErrs(graphSchema, bad).join("\n")).toMatch(/minItems|forbidden|unknown field/);
    expect(validateGraph(bad).ok).toBe(false);
  });

  it("rejects global Run-setting fields on a graph and a node (propertyNames)", () => {
    expect(graphSchema.$defs.globalOnlyField.enum).toEqual([...RUN_SETTINGS_KEYS, "resumeDelays"]);
    for (const k of [...RUN_SETTINGS_KEYS, "resumeDelays"]) {
      const onGraph = { name: "t", goal: "g", version: 1, nodes: [node({})], edges: [], [k]: 1 };
      expect(schemaErrs(graphSchema, onGraph).join("\n"), `graph.${k}`).toContain("forbidden");
      const onNode = { name: "t", goal: "g", version: 1, nodes: [node({ [k]: 1 })], edges: [] };
      expect(schemaErrs(graphSchema, onNode).join("\n"), `node.${k}`).toContain("forbidden");
    }
  });

  it("accepts model fallback chains (A3) in the schema and the validator, and rejects bad chains in both", () => {
    const chained = {
      name: "t", goal: "g", version: 1,
      defaultModel: ["prov/primary", "prov/fallback"],
      nodes: [node({ model: ["prov/primary", "prov/fallback", "prov/last"] })], edges: [],
    };
    expect(schemaErrs(graphSchema, chained)).toEqual([]);
    expect(validateGraph(chained).ok).toBe(true);
    for (const bad of [[], [42], ["a", "b", "c", "d", "e", "f", "g", "h", "i"], 42, [""], ["   "], ["prov/ok", ""], ["prov/ok", "   "], ["/model"], ["prov/"], ["no-slash"], ["pro v/model"], ["prov/mo del"], "", "   "]) {
      const g = { ...chained, defaultModel: bad };
      expect(schemaErrs(graphSchema, g).length, JSON.stringify(bad)).toBeGreaterThan(0);
      expect(validateGraph(g).ok, JSON.stringify(bad)).toBe(false);
      const gn = { ...chained, nodes: [node({ model: bad })] };
      expect(schemaErrs(graphSchema, gn).length, JSON.stringify(bad)).toBeGreaterThan(0);
      expect(validateGraph(gn).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  it("accepts a valid hooks.json sample and rejects a handler with neither command nor url", () => {
    const ok = { $schema: "../docs/schemas/hooks.schema.json", events: {
      node_start: [{ command: "echo start" }],
      node_done: [{ url: "https://example.invalid/hook", timeoutMs: 5000 }],
      tool_pre: [{ command: "check.sh", timeoutMs: 500 }],
    } };
    expect(schemaErrs(hooksSchema, ok)).toEqual([]);
    const bad = { events: { node_failed: [{ timeoutMs: 10 }] } };
    expect(schemaErrs(hooksSchema, bad).length).toBeGreaterThan(0);
  });
});
