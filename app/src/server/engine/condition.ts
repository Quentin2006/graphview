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
 * A failure outcome: the node cannot continue on its own. `needs-user` is an exhausted attempt
 * budget, as terminal as `failed` until a person retries it. `held` is not one: a release continues
 * the same node, so its outcome is still unknown.
 */
export function failureOutcome(status: NodeStatus | undefined): boolean {
  return status === "failed" || status === "needs-user";
}

/** A parent's outcome is settled once it can never change without a retry. */
export function edgeSettled(status: NodeStatus | undefined): boolean {
  return status === "done" || status === "skipped" || failureOutcome(status);
}

/** Whether an edge carries a run: a success edge from a done source (route matching), or a failure edge from a failure outcome. */
export function edgeTaken(edge: GraphEdge, status: NodeStatus | undefined, route: string | undefined): boolean {
  if (failureOutcome(status)) return edge.on === "failure";
  return status === "done" && edge.on !== "failure" && (edge.route === undefined || route === edge.route);
}

/**
 * Whether this parent lets the child start. A collector only waits for settlement; every other node
 * also needs the parent's outcome to be a usable one: a failure outcome only through a failure edge,
 * so an old graph with a plain converging node still waits for the failed parent (as it did before
 * failure edges existed) instead of running with its output missing.
 */
export function parentReady(edge: GraphEdge, status: NodeStatus | undefined, route: string | undefined, collector: boolean): boolean {
  if (!edgeSettled(status)) return false;
  return collector || !failureOutcome(status) || edge.on === "failure";
}

/**
 * Decide whether each edge is live, from the source node's durable status and chosen route.
 * - a success edge is LIVE when its source is done and it has no route, or that route was chosen;
 * - a failure edge is LIVE when its source failed;
 * - an edge is DEAD when its source is skipped, it is a route edge whose route was not chosen, or the source
 *   is a failed condition (no route could be chosen) and the edge is not a failure edge;
 * - edges whose source is waiting/running/otherwise held are pending: neither live nor dead.
 * A skipped source's chosen route is ignored: every edge leaving it is dead.
 */
export function edgeStates(graph: Graph, statuses: Statuses, routes: Record<string, string | undefined>, deadSources: ReadonlySet<string> = new Set()): EdgeState[] {
  return graph.edges.map((edge) => {
    const status = statuses[edge.from] ?? "waiting";
    const live = edgeTaken(edge, status, routes[edge.from]) && !(status === "done" && deadSources.has(edge.from));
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
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const dead = new Set(deadSources);
  const settled = (id: string) => edgeSettled(statuses[id]) || dead.has(id);
  const skip: string[] = [];
  for (let changed = true; changed;) {
    changed = false;
    for (const [id, parents] of incoming) {
      if (statuses[id] !== "waiting" || dead.has(id) || byId.get(id)?.when === "settled") continue;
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

/**
 * Done descendants that consumed a retried node's outcome: the failure branch it took and settled
 * collectors that gathered it (directly or through another collector). Their results describe the
 * old outcome, so a retry must rerun them instead of keeping them done. Once one of them reopens,
 * every done descendant below it consumed a changed input too, so the reset cascades.
 */
export function reopenConsumed(graph: Graph, root: string, statuses: Statuses): string[] {
  const forward = withoutBackEdges(graph);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const seen = new Set([root]);
  const queue = [root];
  const reset: string[] = [];
  for (const id of queue) {
    for (const e of forward.edges) {
      if (e.from !== id || seen.has(e.to) || statuses[e.to] !== "done") continue;
      // The root's ordinary success descendants keep their result; below a reopened node nothing does.
      if (id === root && e.on !== "failure" && byId.get(e.to)?.when !== "settled") continue;
      seen.add(e.to);
      reset.push(e.to);
      queue.push(e.to);
    }
  }
  return reset;
}
