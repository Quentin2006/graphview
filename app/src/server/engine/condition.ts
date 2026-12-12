// Pure routing / skip logic for condition nodes. No engine, database or shell access: the run scheduler
// (run.ts) supplies durable statuses and commits the decisions these helpers make.
import type { Graph, GraphEdge, GraphNode, RoutePredicate } from "../../shared/types.ts";
import type { NodeStatus } from "../../shared/runstate.ts";
import { withoutBackEdges, nodeKind } from "../../shared/validate.ts";

/** Statuses the run doc may hold. Mirrors NodeStatus so helpers here stay pure. */
export type Statuses = Record<string, NodeStatus>;

export interface EdgeState {
  edge: GraphEdge;
  live: boolean;
}

/**
 * Decide whether each edge is live, from the source node's durable status and chosen route.
 * - an edge is LIVE when its source is done and it has no route, or that route was chosen;
 * - an edge is DEAD when its source is skipped, it is a route edge whose route was not chosen, or the source
 *   is a failed condition (no route could be chosen);
 * - edges whose source is waiting/running/otherwise failed are pending: neither live nor dead.
 * A skipped source's chosen route is ignored: every edge leaving it is dead.
 */
export function edgeStates(graph: Graph, statuses: Statuses, routes: Record<string, string | undefined>, deadSources: ReadonlySet<string> = new Set()): EdgeState[] {
  return graph.edges.map((edge) => {
    const status = statuses[edge.from] ?? "waiting";
    const live = status === "done" && !deadSources.has(edge.from) &&
      (edge.route === undefined || routes[edge.from] === edge.route);
    return { edge, live };
  });
}

/** Settle dead forward paths to a fixed point, regardless of graph node order. */
export function routingPass(graph: Graph, statuses: Statuses, routes: Record<string, string | undefined>, deadSources: ReadonlySet<string> = new Set()): { skip: string[] } {
  const incoming = new Map<string, EdgeState[]>();
  for (const state of edgeStates(withoutBackEdges(graph), statuses, routes, deadSources)) {
    const parents = incoming.get(state.edge.to) ?? [];
    parents.push(state);
    incoming.set(state.edge.to, parents);
  }
  const dead = new Set(deadSources);
  const settled = (id: string) => statuses[id] === "done" || statuses[id] === "skipped" || dead.has(id);
  const skip: string[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, parents] of incoming) {
      if (statuses[id] !== "waiting" || dead.has(id)) continue;
      if (parents.every(({ edge, live }) => settled(edge.from) && !live)) {
        dead.add(id);
        skip.push(id);
        changed = true;
      }
    }
  }
  return { skip };
}

/** Names of all routes a condition can choose, in declaration order. */
export function routeNames(condition: GraphNode): string[] {
  return (nodeKind(condition) === "condition" ? condition.condition?.routes ?? [] : []).map((r) => r.name);
}

/** True when every route has a predicate: the engine then routes without an LLM. */
export function isPredicateCondition(node: GraphNode): boolean {
  const routes = nodeKind(node) === "condition" ? node.condition?.routes ?? [] : [];
  return routes.length >= 2 && routes.every((r) => r.when !== undefined);
}

/** Evidence a predicate is evaluated against: direct upstream nodes plus the condition's workspace. */
export interface RouteEvidence {
  /** Exit codes of direct upstream nodes, in edge order (null when a node recorded none). */
  exitCodes: Array<number | null>;
  /** Upstream summaries and output file paths, joined for the regex predicate. */
  text: string;
  /** Parsed JSON of a repo-relative workspace file; undefined when it is missing or invalid. */
  json: (file: string) => unknown;
}

/** A JSON value at a dot path with [index] segments; undefined when any step is missing. */
export function jsonAt(value: unknown, path: string): unknown {
  let cur = value;
  for (const step of path.match(/[^.[\]]+|\[\d+\]/g) ?? []) {
    if (step.startsWith("[")) {
      const i = Number(step.slice(1, -1));
      if (!Array.isArray(cur) || i >= cur.length) return undefined;
      cur = cur[i];
    } else {
      if (cur === null || typeof cur !== "object" || !(step in (cur as object))) return undefined;
      cur = (cur as Record<string, unknown>)[step];
    }
  }
  return cur;
}

/** Structural equality for JSON values: object key order is irrelevant, arrays compare by index. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  return ak.length === bk.length && ak.every((k) => Object.hasOwn(b, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

// A route's `matches` is project data: bound what it can make the schedule pass do.
const MAX_PATTERN_LENGTH = 1_000;
const MAX_TEXT_LENGTH = 100_000;

/**
 * Heuristic guard against catastrophic backtracking: a quantified group that itself quantifies or
 * alternates can blow up exponentially. shortcut: not a full safe-regex analysis, upgrade to a
 * linear-time engine if routes need more expressive patterns.
 */
function riskyPattern(source: string): boolean {
  const body = source.replace(/\\./g, "x").replace(/\[(?:\\.|[^\]])*\]/g, "x");
  return /\([^()]*(?:[+*?]|\|)[^()]*\)[+*?{]/.test(body);
}

/** Why this predicate matched (one line per field), or null when it did not. Fields are ANDed. */
export function predicateMatches(when: RoutePredicate, evidence: RouteEvidence): string | null {
  const reasons: string[] = [];
  if (when.exitCode !== undefined) {
    if (!evidence.exitCodes.includes(when.exitCode)) return null;
    reasons.push(`exit code ${when.exitCode}`);
  }
  if (when.matches !== undefined) {
    if (when.matches.length > MAX_PATTERN_LENGTH || riskyPattern(when.matches)) return null;
    let re: RegExp;
    try { re = new RegExp(when.matches); } catch { return null; } // the validator rejects this; never route on it
    if (!re.test(evidence.text.slice(0, MAX_TEXT_LENGTH))) return null;
    reasons.push(`matched /${when.matches}/`);
  }
  if (when.json !== undefined) {
    const value = jsonAt(evidence.json(when.json.file), when.json.path);
    const ok = when.json.equals === undefined
      ? Boolean(value)
      : deepEqual(value, when.json.equals);
    if (!ok) return null;
    reasons.push(`${when.json.file}:${when.json.path} = ${JSON.stringify(value) ?? "undefined"}`);
  }
  return reasons.length ? reasons.join("; ") : null;
}

/** The first route whose predicate matches, else the default route. route null means the condition fails. */
export function predicateRoute(node: GraphNode, evidence: RouteEvidence): { route: string; reason: string } | { route: null; reason: string } {
  for (const r of node.condition?.routes ?? []) {
    if (!r.when) continue;
    const why = predicateMatches(r.when, evidence);
    if (why) return { route: r.name, reason: `predicate: ${why}` };
  }
  if (node.condition?.default) return { route: node.condition.default, reason: "predicate: no route matched; default route" };
  return { route: null, reason: "No route predicate matched and no default route is set." };
}

/** Instructions for the condition's own conversation. */
export function routeInstructions(node: GraphNode): string {
  const spec = node.condition;
  return `# Routing decision
Choose a route based on the current upstream handoffs and files. Use read to inspect files, then call submit_route(route, reason) exactly once. The reason is passed to the nodes in a loop if you choose to repeat work.
${(spec?.routes ?? []).map((r) => `- ${r.name}: ${r.description}`).join("\n")}
${spec?.default ? `If you omit route in submit_route, it defaults to ${spec.default}.` : "You must name a route."}`;
}

/** Restore undecided descendants so a new condition decision can open another path. */
export function reopenSkipped(graph: Graph, roots: Iterable<string>, statuses: Statuses): string[] {
  const forward = withoutBackEdges(graph);
  const seen = new Set(roots);
  const queue = [...seen];
  const reset: string[] = [];
  for (const id of queue) {
    for (const { from, to } of forward.edges) {
      if (from !== id || seen.has(to) || !["waiting", "skipped"].includes(statuses[to])) continue;
      if (statuses[to] === "skipped") reset.push(to);
      seen.add(to);
      queue.push(to);
    }
  }
  return reset;
}
