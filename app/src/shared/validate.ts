import picomatch from "picomatch";
import type { Graph, GraphEdge, GraphNode, NodeKind } from "./types.ts";

export type { NodeKind } from "./types.ts";
export type ValidationResult = { ok: true; graph: Graph } | { ok: false; errors: string[] };

/** A fork group's computed workspace information. */
export interface ForkGroupInfo {
  source: string;
  parentWorkspace: string;
  join: string;
  branches: Array<{ root: string; workspace: string; nodes: string[] }>;
}

export interface WorkspaceAnalysis {
  workspaceOf: Record<string, string>;
  groups: ForkGroupInfo[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Simple, safe node ids: no dots, slashes, tildes, carets or spaces. */
export const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** The effective kind of a node: an absent `kind` means "agent". */
export function nodeKind(n: GraphNode): NodeKind {
  return n.kind ?? "agent";
}

/** Default automatic-retry budget for agent and join nodes. */
export const DEFAULT_MAX_ATTEMPTS = 5;
/** Command nodes re-run only when the graph asks for it (a plain re-run is deterministic). */
export const DEFAULT_COMMAND_MAX_ATTEMPTS = 1;

/** The effective attempt budget of a node: explicit value wins; milestones never retry. */
export function effectiveMaxAttempts(node: GraphNode): number {
  if (node.maxAttempts !== undefined) return node.maxAttempts;
  const kind = nodeKind(node);
  return kind === "agent" || kind === "join" ? DEFAULT_MAX_ATTEMPTS : DEFAULT_COMMAND_MAX_ATTEMPTS;
}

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
const KIND_FIELDS = ["command", "timeoutSec", "join", "milestone"] as const;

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
      if (n.model !== undefined && typeof n.model !== "string") errors.push(`${w}: model must be a string`);

      // kind and per-kind fields
      let kind: NodeKind = "agent";
      if (n.kind !== undefined) {
        if (n.kind !== "agent" && n.kind !== "command" && n.kind !== "join" && n.kind !== "milestone")
          errors.push(`${w}: kind must be one of "agent", "command", "join", "milestone"`);
        else kind = n.kind;
      }
      if (n.maxAttempts !== undefined && (!Number.isInteger(n.maxAttempts) || (n.maxAttempts as number) < 1 || (n.maxAttempts as number) > 5))
        errors.push(`${w}: maxAttempts must be an integer between 1 and 5`);

      // Fields that belong to exactly one kind are errors on every other kind.
      const owner: Record<string, NodeKind> = { command: "command", timeoutSec: "command", join: "join", milestone: "milestone" };
      for (const f of KIND_FIELDS) {
        if (n[f] === undefined) continue;
        if (kind !== owner[f]) errors.push(`${w}: "${f}" is only allowed on ${owner[f]} nodes (kind is "${kind}")`);
      }
      if (n.model !== undefined && kind === "command") errors.push(`${w}: model is not allowed on command nodes`);
      if (n.model !== undefined && kind === "milestone") errors.push(`${w}: model is not allowed on milestone nodes`);
      if (n.maxAttempts !== undefined && kind === "milestone") errors.push(`${w}: maxAttempts is not allowed on milestone nodes`);

      if (kind === "command") {
        if (n.command === undefined || (typeof n.command !== "string" || n.command.trim() === ""))
          errors.push(`${w}: command must be a non-empty string`);
        if (n.timeoutSec !== undefined && (typeof n.timeoutSec !== "number" || !Number.isFinite(n.timeoutSec) || n.timeoutSec < 1 || n.timeoutSec > 3600))
          errors.push(`${w}: timeoutSec must be a number between 1 and 3600`);
      }
      if (kind === "join") {
        const j = n.join;
        if (j !== undefined && !isObj(j)) errors.push(`${w}: join must be an object`);
        else if (j !== undefined) {
          if (j.mode !== "merge-all" && j.mode !== "pick-one")
            errors.push(`${w}: join.mode must be "merge-all" or "pick-one"`);
          if (j.pickBy !== undefined && j.pickBy !== "agent" && j.pickBy !== "user")
            errors.push(`${w}: join.pickBy must be "agent" or "user"`);
          if (j.criteria !== undefined && typeof j.criteria !== "string") errors.push(`${w}: join.criteria must be a string`);
          if (j.mode === "pick-one" && j.pickBy === undefined)
            errors.push(`${w}: join.pickBy is required when join.mode is "pick-one"`);
          if (j.mode === "merge-all" && j.pickBy !== undefined)
            errors.push(`${w}: join.pickBy is forbidden when join.mode is "merge-all"`);
          if (j.pickBy === "agent" && (j.criteria === undefined || j.criteria === ""))
            errors.push(`${w}: join.criteria is required when join.pickBy is "agent"`);
          if (j.pickBy === "user" && j.criteria !== undefined)
            errors.push(`${w}: join.criteria is only allowed when join.pickBy is "agent"`);
        }
      }
      if (kind === "milestone") {
        const m = n.milestone;
        if (m !== undefined && !isObj(m)) errors.push(`${w}: milestone must be an object`);
        else if (m !== undefined) {
          if (m.approve !== undefined && typeof m.approve !== "boolean") errors.push(`${w}: milestone.approve must be a boolean`);
          if (m.scope !== undefined && m.scope !== "graph" && m.scope !== "working-tree")
            errors.push(`${w}: milestone.scope must be "graph" or "working-tree"`);
          for (const k of Object.keys(m)) if (k !== "approve" && k !== "scope") errors.push(`${w}: unknown field "${k}" in milestone`);
        }
      }

      if (!isObj(n.input) || !Array.isArray(n.input.files) || !n.input.files.every((f) => typeof f === "string"))
        errors.push(`${w}: input.files must be an array of strings`);
      else for (const f of n.input.files as string[]) { const pr = pathProblem(f); if (pr) errors.push(`${w}: input path "${f}" ${pr}`); }
      if (!isObj(n.output) || !Array.isArray(n.output.files) || !n.output.files.every((f) => typeof f === "string"))
        errors.push(`${w}: output.files must be an array of strings`);
      else {
        const noOutputs = n.output.files.length === 0;
        if (noOutputs && kind === "agent")
          errors.push(`${w}: must declare at least one output file`);
        if (kind === "milestone" && !noOutputs)
          errors.push(`${w}: milestone output.files must be []`);
        for (const f of n.output.files as string[]) { const pr = pathProblem(f, "output"); if (pr) errors.push(`${w}: output path "${f}" ${pr}`); }
        if (n.output.summary !== true) errors.push(`${w}: output.summary must be true`);
        if (n.output.check !== undefined && typeof n.output.check !== "string") errors.push(`${w}: output.check must be a string`);
        if (n.output.check !== undefined && kind === "milestone") errors.push(`${w}: output.check is not allowed on milestone nodes`);
      }
    });
  if (!Array.isArray(g.edges)) errors.push("edges must be an array");
  else
    g.edges.forEach((e: unknown, i: number) => {
      if (!isObj(e) || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.label !== "string")
        errors.push(`edges[${i}] must have string from, to and label`);
      else if (e.fork !== undefined && typeof e.fork !== "boolean")
        errors.push(`edges[${i}]: fork must be a boolean`);
    });
  return errors.length === n0;
}

function branchMembers(spaces: Record<string, string>, g: Graph): Array<[string, string[]]> {
  const m = new Map<string, string[]>();
  for (const n of g.nodes) {
    const w = spaces[n.id];
    if (w === "main") continue;
    if (!m.has(w)) m.set(w, []);
    m.get(w)!.push(n.id);
  }
  return [...m];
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

  // duplicate edges (a repeated dependency is never meaningful)
  const seenEdges = new Set<string>();
  for (const e of g.edges) {
    const key = JSON.stringify([e.from, e.to]);
    if (seenEdges.has(key)) errors.push(`duplicate edge ${e.from} → ${e.to}`);
    seenEdges.add(key);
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
  const byId = new Map<string, GraphNode>(g.nodes.map((n) => [n.id, n]));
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
  for (const n of g.nodes) anc(n.id);

  // ---- fork groups and workspaces ---------------------------------------
  const forkEdges = g.edges.filter((e) => e.fork === true);
  const forkEdgeInto = new Map<string, GraphEdge[]>();
  const forkEdgesFrom = new Map<string, GraphEdge[]>();
  for (const e of forkEdges) {
    if (!forkEdgeInto.has(e.to)) forkEdgeInto.set(e.to, []);
    forkEdgeInto.get(e.to)!.push(e);
    if (!forkEdgesFrom.has(e.from)) forkEdgesFrom.set(e.from, []);
    forkEdgesFrom.get(e.from)!.push(e);
  }

  // Branch roots: targets of fork edges.
  for (const [root, es] of forkEdgeInto) {
    const n = byId.get(root)!;
    if (parents.get(root)!.length !== 1 || es.length !== 1)
      errors.push(`node "${root}" is a branch root (target of a fork edge) and must have exactly one incoming edge (that fork edge); it has ${parents.get(root)!.length}`);
    const k = nodeKind(n);
    if (k !== "agent" && k !== "command")
      errors.push(`node "${root}" is a branch root and must be an agent or command node, not "${k}"`);
    // A branch root cannot itself be a fork edge source of the same group's join etc. (nested forks are fine).
  }
  for (const e of forkEdges) {
    const k = nodeKind(byId.get(e.to)!);
    if (k === "join" || k === "milestone")
      errors.push(`fork edge ${e.from} → ${e.to}: a fork edge may not target a ${k} node`);
  }
  for (const [source, es] of forkEdgesFrom) {
    if (es.length < 2)
      errors.push(`fork group from node "${source}" needs at least 2 fork edges; it has ${es.length}`);
    // All fork edges leaving S form one group; snapshot is S's workspace.
    const roots = es.map((e) => e.to);
    if (new Set(roots).size !== roots.length)
      errors.push(`fork group from node "${source}" has duplicate branch roots`);
  }

  // Workspaces: a branch root's workspace is "<source workspace>/<root id>";
  // a join runs in the parent workspace of its parents' branches.
  // Workspace ids are unique, so "<sourceWorkspace>/<root>" identifies both
  // the root and (via its prefix) the workspace the group returns to.
  const pending0 = new Map(indeg);
  const ready0 = [...pending0].filter(([, d]) => d === 0).map(([id]) => id);
  const topo: string[] = [];
  while (ready0.length) {
    const id = ready0.pop()!;
    topo.push(id);
    for (const t of out.get(id)!) {
      pending0.set(t, pending0.get(t)! - 1);
      if (pending0.get(t) === 0) ready0.push(t);
    }
  }
  const spaces: Record<string, string> = Object.fromEntries(g.nodes.map((n) => [n.id, "main"]));
  const parentWsOf = new Map<string, string>();
  const parentWorkspaceOf = (w: string): string => parentWsOf.get(w) ?? "main";
  for (const id of topo) {
    const n = byId.get(id)!;
    const fe = forkEdgeInto.get(id)?.[0];
    if (fe) {
      const src = fe.from;
      const prefix = spaces[src] === "main" ? src : spaces[src];
      spaces[id] = `${prefix}/${id}`;
      parentWsOf.set(spaces[id], spaces[src]);
      continue;
    }
    const ps = parents.get(id)!;
    if (!ps.length) continue;
    if (nodeKind(n) === "join") {
      const w = parentWorkspaceOf(spaces[ps[0]!]);
      if (ps.some((p) => parentWorkspaceOf(spaces[p]) !== w))
        errors.push(`node "${id}": a join's parents must all be branches of the same fork group`);
      spaces[id] = w;
      continue;
    }
    const ws = new Set(ps.map((p) => spaces[p]));
    if (ws.size > 1)
      errors.push(`node "${id}" takes inputs from different workspaces (${[...ws].join(", ")}); only a join can bring branches back`);
    spaces[id] = ws.size === 1 ? ps.map((p) => spaces[p])[0]! : spaces[ps[0]!];
  }

  // Join -> group: a join's parents must be in branches of exactly one group G,
  // every branch of G must feed it, and each group has exactly one join.
  const groupKeyBySource = new Map<string, string>();
  const joins = g.nodes.filter((n) => nodeKind(n) === "join");
  for (const j of joins) {
    const ps = parents.get(j.id)!;
    if (!ps.length) {
      errors.push(`node "${j.id}": a join must have parents (branches of a fork group)`);
      continue;
    }
    const sources = new Set<string>();
    for (const p of ps) {
      const ws = spaces[p];
      const owners = [...forkEdgesFrom.entries()]
        .filter(([, es]) => es.some((e) => spaces[e.to] === ws))
        .map(([source]) => source);
      if (!owners.length) {
        errors.push(`node "${j.id}": parent "${p}" is not in a branch of a fork group; a join's parents must all be branches of one fork group`);
      } else {
        // A nested branch belongs to both its own group and the outer group;
        // prefer the group whose parent workspace the join returns to.
        const outer = owners.find((s) => spaces[s] === parentWorkspaceOf(ws)) ?? owners[0]!;
        sources.add(outer);
      }
    }
    if (sources.size > 1)
      errors.push(`node "${j.id}" takes inputs from different fork groups (${[...sources].join(", ")}); a join can bring back exactly one group`);
    if (sources.size === 1) {
      const source = [...sources][0]!;
      if (groupKeyBySource.has(source))
        errors.push(`fork group from node "${source}" has more than one join ("${groupKeyBySource.get(source)}" and "${j.id}"); each fork group needs exactly one join`);
      else groupKeyBySource.set(source, j.id);
    }
  }
  for (const source of forkEdgesFrom.keys()) {
    if (!groupKeyBySource.has(source) && forkEdgesFrom.get(source)!.length >= 2)
      errors.push(`fork group from node "${source}" has no join; every fork group needs exactly one join`);
  }

  // Group membership: every branch (and every node inside it) must feed the group's join.
  if (!errors.length) {
    for (const [source, joinId] of groupKeyBySource) {
      const branches = forkEdgesFrom.get(source)!.map((e) => ({ root: e.to, workspace: spaces[e.to]! }));
      for (const b of branches) {
        if (!anc(joinId).has(b.root))
          errors.push(`fork group from node "${source}": branch "${b.root}" does not feed join "${joinId}"`);
      }
      for (const [w, members] of branchMembers(spaces, g)) {
        const b = branches.find((x) => x.workspace === w);
        if (!b) continue;
        for (const id of members) {
          if (anc(joinId).has(id)) continue;
          errors.push(`node "${id}" is inside branch "${w}" of the fork group from "${source}" but is not an ancestor of join "${joinId}"; every branch node must feed the join`);
        }
      }
    }
    for (const n of g.nodes)
      if (nodeKind(n) === "milestone" && spaces[n.id] !== "main")
        errors.push(`node "${n.id}": a milestone must be in workspace "main" (it is in "${spaces[n.id]}")`);
  }

  // every input produced upstream (unchanged)
  for (const n of g.nodes) {
    const upstream = [...anc(n.id)].map((id) => byId.get(id)!);
    for (const f of n.input.files) {
      if (!upstream.some((u) => u.output.files.some((o) => covers(o, f))))
        errors.push(`node "${n.id}": input "${f}" is not produced by any upstream node`);
    }
  }

  // Parallel nodes must not write overlapping files. Exception: nodes in
  // different branches of the SAME fork group (at any nesting depth) write
  // separate worktrees and may overlap.
  // branchParent[branchWorkspace] = the parent workspace of that fork group.
  const branchParent = new Map<string, string>();
  for (const source of groupKeyBySource.keys()) {
    const parent = spaces[source]!;
    for (const e of forkEdgesFrom.get(source)!) branchParent.set(spaces[e.to]!, parent);
  }
  /** All branch workspaces containing a node in w (innermost first). */
  const branchChain = (w: string): string[] => {
    const chain: string[] = [];
    let cur = w;
    for (let guard = 0; guard < 100; guard++) {
      const parent = branchParent.get(cur);
      if (parent === undefined) break; // "main" or an unknown workspace
      chain.push(cur);
      cur = parent;
    }
    return chain;
  };
  const mayOverlapAcrossBranches = (wa: string, wb: string): boolean => {
    if (wa === wb || wa === "main" || wb === "main") return false;
    const ca = branchChain(wa), cb = branchChain(wb);
    // If both chains contain branches of the same group, the two nodes are in
    // different branches of that group (wa !== wb) — separate worktrees.
    for (const a of ca) {
      const parent = branchParent.get(a)!;
      if (cb.some((b) => b !== a && branchParent.get(b) === parent)) return true;
    }
    return false;
  };
  for (let i = 0; i < g.nodes.length; i++) {
    for (let j = i + 1; j < g.nodes.length; j++) {
      const a = g.nodes[i]!, b = g.nodes[j]!;
      if (anc(a.id).has(b.id) || anc(b.id).has(a.id)) continue; // ordered, can't run together
      if (mayOverlapAcrossBranches(spaces[a.id] ?? "main", spaces[b.id] ?? "main")) continue;
      for (const fa of a.output.files)
        for (const fb of b.output.files)
          if (overlaps(fa, fb))
            errors.push(`nodes "${a.id}" and "${b.id}" can run in parallel but may both write "${fa}" / "${fb}"; make the outputs more specific so they cannot overlap`);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, graph: g };
}

/**
 * Compute each node's workspace and all fork groups. ONLY VALID TO CALL ON A GRAPH
 * THAT PASSED validateGraph: on an invalid graph the results are partial and wrong.
 * Workspace ids are "main" or "<sourceId>/<rootId>" (nested: a/b/c).
 */
export function analyzeWorkspaces(g: Graph): WorkspaceAnalysis {
  const parents = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  const out = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  const indeg = new Map<string, number>(g.nodes.map((n) => [n.id, 0]));
  for (const e of g.edges) {
    parents.get(e.to)!.push(e.from);
    out.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const forkInto = new Map<string, string>();
  const forkFrom = new Map<string, string[]>();
  for (const e of g.edges) {
    if (e.fork !== true) continue;
    forkInto.set(e.to, e.from);
    if (!forkFrom.has(e.from)) forkFrom.set(e.from, []);
    forkFrom.get(e.from)!.push(e.to);
  }

  const pending = new Map(indeg);
  const ready = [...pending].filter(([, d]) => d === 0).map(([id]) => id);
  const workspaceOf: Record<string, string> = Object.fromEntries(g.nodes.map((n) => [n.id, "main"]));
  const parentWs = new Map<string, string>();
  while (ready.length) {
    const id = ready.pop()!;
    const src = forkInto.get(id);
    if (src) {
      const prefix = workspaceOf[src] === "main" ? src : workspaceOf[src];
      workspaceOf[id] = `${prefix}/${id}`;
      parentWs.set(workspaceOf[id], workspaceOf[src]);
    } else if (nodeKind(byId.get(id)!) === "join") {
      workspaceOf[id] = parentWs.get(workspaceOf[parents.get(id)![0]!]) ?? "main";
    } else if (parents.get(id)!.length) workspaceOf[id] = workspaceOf[parents.get(id)![0]!];
    for (const t of out.get(id)!) {
      pending.set(t, pending.get(t)! - 1);
      if (pending.get(t) === 0) ready.push(t);
    }
  }

  // Ancestors (for grouping branch members).
  const ancestors = new Map<string, Set<string>>();
  const anc = (id: string): Set<string> => {
    let s = ancestors.get(id);
    if (s) return s;
    s = new Set();
    ancestors.set(id, s);
    for (const p of parents.get(id)!) { s.add(p); for (const a of anc(p)) s.add(a); }
    return s;
  };
  const groups: ForkGroupInfo[] = [];
  for (const [source, roots] of forkFrom) {
    const branchWs = new Set(roots.map((r) => workspaceOf[r]));
    const join = g.nodes.find((n) =>
      nodeKind(n) === "join" &&
      parents.get(n.id)!.length > 0 &&
      parents.get(n.id)!.every((p) => branchWs.has(workspaceOf[p]))
    )!;
    const branches = roots.map((root) => ({
      root,
      workspace: workspaceOf[root],
      nodes: g.nodes.filter((n) => {
        const w = workspaceOf[n.id];
        return w === workspaceOf[root] || w.startsWith(workspaceOf[root] + "/");
      }).map((n) => n.id).filter((id) => id !== join.id && anc(join.id).has(id)),
    }));
    groups.push({ source, parentWorkspace: workspaceOf[source], join: join.id, branches });
  }
  return { workspaceOf, groups };
}
