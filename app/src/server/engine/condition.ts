// Pure routing / skip logic for condition nodes. No engine, database or shell access: the run scheduler
// (run.ts) supplies durable statuses and commits the decisions these helpers make.
import type { Graph, GraphEdge, GraphNode } from "../../shared/types.ts";
import type { NodeStatus } from "../../shared/runstate.ts";
import { conditionOf, matchCommandRoute, nodeKind } from "../../shared/validate.ts";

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

/** Is the source of this edge settled (done or skipped)? Edges from other nodes cannot decide a child yet. */
const settled = (s: NodeStatus | undefined): boolean => s === "done" || s === "skipped";

/**
 * The scheduler's per-pass routing decision. Returns node ids that must become skipped, and node ids that may
 * start (every parent settled, at least one live incoming edge). Applied repeatedly in graph order within one
 * pass so a skip chain propagates without waiting for another scheduling cycle.
 *
 * Nodes with no incoming edges are roots: they follow the ordinary "all parents settled" rule with zero parents
 * and need at least one live edge only when they have edges (roots have none, so they always start).
 */
export function routingPass(graph: Graph, statuses: Statuses, routes: Record<string, string | undefined>, deadSources: ReadonlySet<string> = new Set()): {
  skip: string[]; start: string[];
} {
  const current: Statuses = { ...statuses };
  const edges = edgeStates(graph, current, routes, deadSources);
  const skip: string[] = [];
  const start: string[] = [];
  for (const node of graph.nodes) {
    if (settled(current[node.id])) continue;
    const incoming = edges.filter((e) => e.edge.to === node.id);
    if (incoming.length === 0) continue; // root: the caller decides when it starts
    if (!incoming.every((e) => settled(current[e.edge.from]) || deadSources.has(e.edge.from))) continue;
    if (incoming.some((e) => e.live)) { start.push(node.id); continue; }
    // No live path remains (dead route, skipped or failed parents): settle this node as skipped.
    current[node.id] = "skipped";
    skip.push(node.id);
    // A skipped node has no live outgoing edges: settle its descendants in this same pass.
    for (const e of edges) if (e.edge.from === node.id) e.live = false;
  }
  return { skip, start };
}

/** Names of all routes a condition can choose, in declaration order. */
export function routeNames(condition: GraphNode): string[] {
  return (nodeKind(condition) === "condition" ? condition.condition?.routes ?? [] : []).map((r) => r.name);
}

/** Evaluate a condition from its parent's durable result. No LLM, no shell. */
export function evaluateCondition(args: {
  graph: Graph;
  condition: GraphNode;
  status: NodeStatus | undefined;
  exitCode: number | null;
  commandOutput: string | null;
  parentRoute: string | undefined;
}): { route: string; summary: string } | { error: string } {
  const { graph, condition, status, exitCode, commandOutput, parentRoute } = args;
  const spec = condition.condition;
  if (!spec) return { error: `condition "${condition.id}" has no condition spec` };
  if (status !== "done") return { error: `condition "${condition.id}" cannot evaluate: its parent is not done` };
  const parent = graph.nodes.find((n) => graph.edges.some((e) => e.from === n.id && e.to === condition.id));
  if (!parent || nodeKind(parent) === "command") {
    const code = exitCode ?? 0;
    const out = commandOutput ?? "";
    const route = matchCommandRoute(spec, code, out);
    if (route === null)
      return { error: `No route matched command "${parent?.id ?? "?"}" (exit ${code}). Tested: ${spec.routes.map((r) => r.name).join(", ")}. Add a default route to condition "${condition.id}" or adjust its criteria.` };
    return { route, summary: `route: ${route} (exit ${code})` };
  }
  if (!parentRoute)
    return { error: `Agent "${parent.id}" did not submit a route. Choose one of: ${routeNames(condition).join(", ")}.` };
  if (!routeNames(condition).includes(parentRoute))
    return { error: `Agent "${parent.id}" submitted unknown route "${parentRoute}". Valid routes: ${routeNames(condition).join(", ")}.` };
  return { route: parentRoute, summary: `route: ${parentRoute} (chosen by ${parent.id})` };
}

/** Route choices available to an agent feeding a condition; empty for every other node. */
export function agentRoutes(graph: Graph, nodeId: string): GraphNode | undefined {
  const child = conditionOf(graph, nodeId);
  return child && nodeKind(child) === "condition" ? child : undefined;
}

/** Short instructions appended to an agent node's system prompt when it must submit a route. */
export function routeInstructions(condition: GraphNode): string {
  const routes = condition.condition?.routes ?? [];
  return `# Route\nYou feed a condition node. You MUST choose exactly one route when you call submit_output: pass a \`route\` string with one of the names below. Your choice decides which downstream nodes run.\n${routes.map((r) => `- ${r.name}${r.description ? `: ${r.description}` : ""}`).join("\n")}`;
}

/** Readable tool error listing the routes, so the agent can retry with a valid value. */
export function routeError(condition: GraphNode, got: unknown): string {
  const names = routeNames(condition);
  return `Invalid route ${got === undefined ? "(missing)" : JSON.stringify(String(got))}. This node feeds condition "${condition.id}"; submit_output requires a \`route\` string, one of: ${names.join(", ")}.`;
}

/**
 * Manual retry of a condition's parent re-opens routing: reset that condition itself and every node downstream
 * of it that is skipped or waiting back to waiting; downstream nodes that are done, failed or running are never
 * reset. Kept deliberately small: it is a reset of undecided downstream work, not a replay of completed nodes.
 */
export function resetRoutingDownstream(args: {
  graph: Graph;
  statuses: Statuses;
  routes: Record<string, string | undefined>;
  parentId: string;
}): string[] {
  const { graph, statuses, routes, parentId } = args;
  const condition = conditionOf(graph, parentId);
  if (!condition) return [];
  const pending = new Set<string>([condition.id]);
  const reset: string[] = [];
  for (let guard = 0; guard < graph.nodes.length + 1 && pending.size; guard++) {
    const next = new Set<string>();
    for (const id of pending) {
      const status = statuses[id];
      if (status === undefined || status === "running") continue;
      // The condition itself is always re-evaluated; downstream, only undecided work (waiting/skipped) resets.
      const eligible = id === condition.id || status === "waiting" || status === "skipped";
      if (eligible) {
        statuses[id] = "waiting";
        reset.push(id);
        routes[id] = undefined;
        for (const e of graph.edges) if (e.from === id) next.add(e.to);
      }
    }
    pending.clear();
    for (const id of next) pending.add(id);
  }
  return reset;
}
