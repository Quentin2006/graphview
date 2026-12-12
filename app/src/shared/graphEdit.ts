// Pure graph edit operations shared by the canvas draft, the node panel and the node editor.
// Every op returns a new graph (the input is never mutated) plus the validator's errors for it:
// an op is applied even when the result is invalid, because a half-finished canvas draft is
// legitimate (an edge deleted before its input is fixed). Callers refuse a gesture by checking
// errors before keeping the result, and the dirty bar shows the first error otherwise.

import type { Graph, GraphEdge, GraphNode, NodeKind, SubgraphSpec } from "./types.ts";
import { nodeKind, overlaps, validateGraph } from "./validate.ts";

export interface GraphEdit {
  graph: Graph;
  /** validateGraph(graph) errors; empty when the edited graph is valid. */
  errors: string[];
}

const edit = (graph: Graph): GraphEdit => {
  const v = validateGraph(graph);
  return { graph, errors: v.ok ? [] : v.errors };
};

/** Stable identity of an edge: a graph has at most one edge per from → to pair. */
export const edgeKey = (e: Pick<GraphEdge, "from" | "to">): string => `${e.from}→${e.to}`;

/** A unique, NODE_ID_RE-safe id derived from `base`, suffixed -2, -3... on collision. */
export function uniqueNodeId(g: Graph, base: string): string {
  const taken = new Set(g.nodes.map((n) => n.id));
  let root = base.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 55);
  if (!root) root = "node";
  if (!/^[a-z]/.test(root)) root = `n${root}`;
  if (!taken.has(root)) return root;
  for (let i = 2; ; i++) if (!taken.has(`${root}-${i}`)) return `${root}-${i}`;
}

/** Validator-satisfying defaults for a new node: agent (placeholder prompt + <id>.out),
 *  condition (two routes), join (merge-all), subgraph (one child agent as its exit) and
 *  milestone (no outputs). */
export function minimalNode(kind: NodeKind, id: string): GraphNode {
  const node: GraphNode = { id, title: id, prompt: "", kind, input: { files: [] }, output: { files: [], summary: true } };
  if (kind === "agent") return { ...node, prompt: `Describe what "${id}" should do.`, output: { files: [`${id}.out`], summary: true } };
  if (kind === "condition")
    return {
      ...node,
      condition: {
        routes: [
          { name: "yes", description: `when "${id}" succeeded` },
          { name: "no", description: `when "${id}" needs another pass` },
        ],
      },
    };
  if (kind === "join") return { ...node, join: { mode: "merge-all" } };
  if (kind === "task") return { ...node, task: { command: `echo "${id}"` } };
  if (kind === "subgraph") {
    const child = minimalNode("agent", "step");
    return {
      ...node,
      // the subgraph's outputs must cover what its exits write
      output: { files: child.output.files, summary: true },
      subgraph: { graph: { name: id, goal: "", version: 1, nodes: [child], edges: [] }, exits: [{ node: child.id }] },
    };
  }
  return node; // milestone
}

export function addNode(g: Graph, node: GraphNode): GraphEdit {
  return edit({ ...g, nodes: [...g.nodes, node] });
}

/** Remove nodes and every incident edge. */
export function removeNodes(g: Graph, ids: Iterable<string>): GraphEdit {
  const gone = new Set(ids);
  return edit({
    ...g,
    nodes: g.nodes.filter((n) => !gone.has(n.id)),
    edges: g.edges.filter((e) => !gone.has(e.from) && !gone.has(e.to)),
  });
}

export function removeEdges(g: Graph, edges: Iterable<Pick<GraphEdge, "from" | "to">>): GraphEdit {
  const gone = new Set([...edges].map(edgeKey));
  return edit({ ...g, edges: g.edges.filter((e) => !gone.has(edgeKey(e))) });
}

export function connect(g: Graph, edge: GraphEdge): GraphEdit {
  return edit({ ...g, edges: [...g.edges, { ...edge }] });
}

/** Patch an edge's label/fork/route; a route set to undefined is removed. */
export function updateEdge(g: Graph, from: string, to: string, patch: Partial<Pick<GraphEdge, "label" | "fork" | "route">>): GraphEdit {
  return edit({ ...g, edges: g.edges.map((e) => (e.from === from && e.to === to ? { ...e, ...patch } : e)) });
}

export interface DuplicateResult extends GraphEdit {
  /** The new node's id (the requested id when the node is unknown). */
  id: string;
}

/**
 * Clone a node under a fresh id, with its incoming edges (inputs stay produced upstream) and its
 * self edges. Outgoing edges are NOT cloned: the copy would share the original's outputs and trip
 * the parallel-output check. The clone produces no files yet; an agent clone gets <copyId>.out
 * because agent outputs must declare at least one file.
 */
/**
 * Move a cloned subgraph's exit outputs under `prefix` (and any child inputs reading them), so the
 * copy's outputs don't collide with the original's when both can run in parallel.
 */
function namespaceSubgraph(spec: SubgraphSpec, prefix: string): void {
  const exitIds = new Set(spec.exits.map((x) => x.node));
  const moved = new Set(spec.graph.nodes.filter((n) => exitIds.has(n.id)).flatMap((n) => n.output.files));
  if (!moved.size) return;
  for (const n of spec.graph.nodes) {
    // A nested subgraph exit must keep covering its own renamed exits.
    if (exitIds.has(n.id) && n.subgraph) namespaceSubgraph(n.subgraph, prefix);
    n.output.files = n.output.files.map((f) => (moved.has(f) ? `${prefix}/${f}` : f));
    n.input.files = n.input.files.map((f) => ([...moved].some((o) => overlaps(o, f)) ? `${prefix}/${f}` : f));
  }
}

export function duplicateNode(g: Graph, id: string): DuplicateResult {
  const node = g.nodes.find((n) => n.id === id);
  if (!node) return { graph: g, errors: [`node "${id}" is not in the graph`], id };
  const copyId = uniqueNodeId(g, `${id}-copy`);
  const inEdges = g.edges.filter((e) => e.to === id && e.from !== id).map((e) => ({ ...e, to: copyId }));
  const selfEdges = g.edges.filter((e) => e.from === id && e.to === id).map((e) => ({ ...e, from: copyId, to: copyId }));
  const copied = structuredClone(node);
  const kind = nodeKind(copied);
  if (kind === "subgraph" && copied.subgraph) namespaceSubgraph(copied.subgraph, copyId);
  // A subgraph's declared outputs must cover (and only cover) what its exits write, so rebuild
  // them from the copied child instead of dropping them: the Duplicate button refuses an invalid copy.
  const exitIds = new Set(copied.subgraph?.exits.map((x) => x.node) ?? []);
  const exitFiles = (copied.subgraph?.graph.nodes ?? []).filter((n) => exitIds.has(n.id)).flatMap((n) => n.output.files);
  const files = kind === "agent" ? [`${copyId}.out`] : kind === "subgraph" ? [...new Set(exitFiles)] : [];
  const clone: GraphNode = { ...copied, id: copyId, output: { ...copied.output, files } };
  return { ...edit({ ...g, nodes: [...g.nodes, clone], edges: [...g.edges, ...inEdges, ...selfEdges] }), id: copyId };
}
