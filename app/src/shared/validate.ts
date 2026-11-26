import picomatch from "picomatch";
import type { Graph, GraphNode } from "./types.ts";

export type ValidationResult = { ok: true; graph: Graph } | { ok: false; errors: string[] };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Node ids become git branch names and worktree folder names: no dots, slashes, tildes, carets or spaces. */
export const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

// ---- glob helpers --------------------------------------------------------
/** Strip leading "./", collapse duplicate slashes and "/./" segments, drop a trailing slash. */
export function normalizePath(p: string): string {
  let out = p.replace(/\/{2,}/g, "/").replace(/(^|\/)(\.\/)+/g, "$1");
  if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

const matchers = new Map<string, (s: string) => boolean>();
function matcher(glob: string) {
  let m = matchers.get(glob);
  if (!m) matchers.set(glob, (m = picomatch(glob, { dot: true })));
  return m;
}

/**
 * Does pattern `outer` cover everything named by `inner`? Sound: a glob `inner` is never
 * matched as text (so `src/*` does not cover `src/**`). A literal inner goes through the
 * matcher; a glob inner is covered only by equality or by a literal-prefix `X/**` (or `**`).
 */
export function covers(outer: string, inner: string): boolean {
  const o = normalizePath(outer), i = normalizePath(inner);
  if (o === i) return true;
  if (isLiteral(i)) return matcher(o)(i);
  if (o === "**") return true;
  if (o.endsWith("/**")) {
    const x = o.slice(0, -3);
    return isLiteral(x) && i.startsWith(x + "/");
  }
  return false;
}

const isLiteral = (p: string) => !picomatch.scan(p).isGlob;
const segs = (p: string) => p.split("/").filter(Boolean);
/** Static leading directory segments (the whole path for a literal). */
function staticBase(p: string): string[] {
  return isLiteral(p) ? segs(p) : segs(picomatch.scan(p).base);
}
const extOf = (p: string) => /^\*\.([A-Za-z0-9]+)$/.exec(segs(p).at(-1) ?? "")?.[1];

/**
 * Could two output patterns write the same file? Conservative: false only when provably disjoint.
 */
export function overlaps(a: string, b: string): boolean {
  // case-insensitive for this decision only (case-folding file systems): lower-case both
  const x = normalizePath(a).toLowerCase(), y = normalizePath(b).toLowerCase();
  if (x === y) return true;
  const lx = isLiteral(x), ly = isLiteral(y);
  if (lx && ly) return false; // two different literal files
  if (lx) return matcher(y)(x); // a literal names exactly one file
  if (ly) return matcher(x)(y);
  // both globs: disjoint if their static base directories don't nest
  const bx = staticBase(x), by = staticBase(y);
  const n = Math.min(bx.length, by.length);
  for (let i = 0; i < n; i++) if (bx[i] !== by[i]) return false;
  // or both end in "*.ext" with different literal extensions
  const ex = extOf(x), ey = extOf(y);
  if (ex && ey && ex !== ey) return false;
  return true; // unsure: report overlap
}

/** Why a declared path is unsafe, or null. */
export function pathProblem(p: string, kind: "input" | "output" = "input"): string | null {
  if (typeof p !== "string" || p.trim() === "") return "is empty";
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p) || p.startsWith("~")) return "is an absolute path";
  if (p.split(/[\\/]/).includes("..")) return 'contains a ".." segment';
  if (p.startsWith("!")) return "is a negation pattern";
  if (kind === "output" && ["", "."].includes(normalizePath(p))) return "refers to the whole project root";
  return null;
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
      if (typeof n.id !== "string" || !NODE_ID_RE.test(n.id))
        errors.push(`${w}: node id must match ^[a-z0-9][a-z0-9-]{0,62}$ (lowercase letters, digits and hyphens)`);
      if (typeof n.title !== "string" || !n.title) errors.push(`${w}: title must be a non-empty string`);
      if (typeof n.prompt !== "string") errors.push(`${w}: prompt must be a string`);
      if (typeof n.checkpoint !== "boolean") errors.push(`${w}: checkpoint must be a boolean`);
      if (n.model !== undefined && typeof n.model !== "string") errors.push(`${w}: model must be a string`);
      if (!isObj(n.input) || !Array.isArray(n.input.files) || !n.input.files.every((f) => typeof f === "string"))
        errors.push(`${w}: input.files must be an array of strings`);
      else for (const f of n.input.files as string[]) { const pr = pathProblem(f); if (pr) errors.push(`${w}: input path "${f}" ${pr}`); }
      if (!isObj(n.output) || !Array.isArray(n.output.files) || !n.output.files.every((f) => typeof f === "string"))
        errors.push(`${w}: output.files must be an array of strings`);
      else {
        if (n.output.files.length === 0) errors.push(`${w}: must declare at least one output file`);
        for (const f of n.output.files as string[]) { const pr = pathProblem(f, "output"); if (pr) errors.push(`${w}: output path "${f}" ${pr}`); }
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
            errors.push(`nodes "${a.id}" and "${b.id}" can run in parallel but may both write "${fa}" / "${fb}"; make the outputs more specific so they cannot overlap`);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, graph: g };
}
