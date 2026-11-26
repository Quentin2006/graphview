import type { Graph, GraphNode } from "./types.ts";

export type ValidationResult = { ok: true; graph: Graph } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStrArr = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === "string" && x.length > 0);

// ---- glob helpers --------------------------------------------------------
function globToRegExp(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** Does pattern `outer` cover everything named by `inner`? (inner treated as a path/pattern string) */
export function covers(outer: string, inner: string): boolean {
  return outer === inner || globToRegExp(outer).test(inner);
}

/** Could two output patterns write the same file? */
export function overlaps(a: string, b: string): boolean {
  return covers(a, b) || covers(b, a);
}

// ---- shape ---------------------------------------------------------------
function checkShape(g: unknown, errors: string[]): g is Graph {
  if (!isObj(g)) {
    errors.push("graph must be an object");
    return false;
  }
  const n0 = errors.length;
  if (typeof g.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(g.name)) errors.push("name must be a simple identifier (letters, digits, - _)");
  if (typeof g.goal !== "string") errors.push("goal must be a string");
  if (!Number.isInteger(g.version) || (g.version as number) < 1) errors.push("version must be a positive integer");
  if (g.defaultModel !== undefined && typeof g.defaultModel !== "string") errors.push("defaultModel must be a string");
  if (!Number.isInteger(g.parallelCap) || (g.parallelCap as number) < 1) errors.push("parallelCap must be a positive integer");
  if (!Array.isArray(g.nodes)) errors.push("nodes must be an array");
  else
    g.nodes.forEach((n: unknown, i: number) => {
      const at = `nodes[${i}]`;
      if (!isObj(n)) return void errors.push(`${at} must be an object`);
      const w = typeof n.id === "string" ? `node "${n.id}"` : at;
      if (typeof n.id !== "string" || !n.id) errors.push(`${at}.id must be a non-empty string`);
      if (typeof n.title !== "string" || !n.title) errors.push(`${w}: title must be a non-empty string`);
      if (typeof n.prompt !== "string") errors.push(`${w}: prompt must be a string`);
      if (typeof n.checkpoint !== "boolean") errors.push(`${w}: checkpoint must be a boolean`);
      if (n.model !== undefined && typeof n.model !== "string") errors.push(`${w}: model must be a string`);
      if (!isObj(n.input) || !isStrArr(n.input.files)) errors.push(`${w}: input.files must be an array of strings`);
      if (!isObj(n.output) || !isStrArr(n.output.files)) errors.push(`${w}: output.files must be an array of strings`);
      else {
        if (n.output.summary !== true) errors.push(`${w}: output.summary must be true`);
        if (n.output.check !== undefined && typeof n.output.check !== "string") errors.push(`${w}: output.check must be a string`);
      }
    });
  if (!Array.isArray(g.edges)) errors.push("edges must be an array");
  else
    g.edges.forEach((e: unknown, i: number) => {
      if (!isObj(e) || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.label !== "string")
        errors.push(`edges[${i}] must have string from, to and label`);
    });
  return errors.length === n0;
}

// ---- graph rules ---------------------------------------------------------
export function validateGraph(input: unknown): ValidationResult {
  const errors: string[] = [];
  if (!checkShape(input, errors)) return { ok: false, errors };
  const g = input;

  const ids = new Set<string>();
  for (const n of g.nodes) {
    if (ids.has(n.id)) errors.push(`duplicate node id "${n.id}"`);
    ids.add(n.id);
  }

  // dangling edges
  for (const e of g.edges) {
    if (!ids.has(e.from)) errors.push(`edge ${e.from} → ${e.to}: unknown node "${e.from}"`);
    if (!ids.has(e.to)) errors.push(`edge ${e.from} → ${e.to}: unknown node "${e.to}"`);
    if (e.from === e.to) errors.push(`edge ${e.from} → ${e.to}: a node cannot depend on itself`);
  }
  if (errors.length) return { ok: false, errors };

  // cycles (Kahn)
  const out = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  const indeg = new Map<string, number>(g.nodes.map((n) => [n.id, 0]));
  for (const e of g.edges) {
    out.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  const queue = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  let seen = 0;
  const deg = new Map(indeg);
  while (queue.length) {
    const id = queue.pop()!;
    seen++;
    for (const t of out.get(id)!) {
      deg.set(t, deg.get(t)! - 1);
      if (deg.get(t) === 0) queue.push(t);
    }
  }
  if (seen < g.nodes.length) {
    const stuck = [...deg].filter(([, d]) => d > 0).map(([id]) => id);
    errors.push(`cycle detected among: ${stuck.join(", ")}`);
    return { ok: false, errors };
  }

  // reachability: ancestors per node
  const parents = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  for (const e of g.edges) parents.get(e.to)!.push(e.from);
  const ancestors = new Map<string, Set<string>>();
  const anc = (id: string): Set<string> => {
    let s = ancestors.get(id);
    if (s) return s;
    s = new Set();
    ancestors.set(id, s);
    for (const p of parents.get(id)!) {
      s.add(p);
      for (const a of anc(p)) s.add(a);
    }
    return s;
  };
  const byId = new Map<string, GraphNode>(g.nodes.map((n) => [n.id, n]));
  for (const n of g.nodes) anc(n.id);

  // every input produced upstream
  for (const n of g.nodes) {
    const upstream = [...anc(n.id)].map((id) => byId.get(id)!);
    for (const f of n.input.files) {
      if (!upstream.some((u) => u.output.files.some((o) => covers(o, f))))
        errors.push(`node "${n.id}": input "${f}" is not produced by any upstream node`);
    }
  }

  // parallel nodes must not write overlapping files
  for (let i = 0; i < g.nodes.length; i++) {
    for (let j = i + 1; j < g.nodes.length; j++) {
      const a = g.nodes[i]!, b = g.nodes[j]!;
      if (anc(a.id).has(b.id) || anc(b.id).has(a.id)) continue; // ordered, can't run together
      for (const fa of a.output.files)
        for (const fb of b.output.files)
          if (overlaps(fa, fb))
            errors.push(`nodes "${a.id}" and "${b.id}" can run in parallel but both write "${fa}" / "${fb}"`);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, graph: g };
}
