// Pure routing / skip logic for condition nodes. No engine, database or shell access: the run scheduler
// (run.ts) supplies durable statuses and commits the decisions these helpers make.
import type { Graph, GraphEdge, GraphNode } from "../../shared/types.ts";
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

/** Instructions for the condition's own conversation. */
export function routeInstructions(node: GraphNode): string {
  const spec = node.condition;
  return `# Routing decision
Choose a route based on the current upstream handoffs and files. Use read to inspect files, then call submit_route(route, reason) exactly once. The reason is handed to the nodes this route starts, and to the nodes in a loop if you choose to repeat work.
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
