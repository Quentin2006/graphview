// Pure graph edit operations shared by the canvas draft, the node panel and the node editor.
// Every op returns a new graph (the input is never mutated) plus the validator's errors for it:
// an op is applied even when the result is invalid, because a half-finished canvas draft is
// legitimate (an edge deleted before its input is fixed). Callers refuse a gesture by checking
// errors before keeping the result, and the dirty bar shows the first error otherwise.

import type { Graph, GraphEdge, GraphNode, NodeKind } from "./types.ts";
import { nodeKind, validateGraph } from "./validate.ts";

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
export function duplicateNode(g: Graph, id: string): DuplicateResult {
  const node = g.nodes.find((n) => n.id === id);
  if (!node) return { graph: g, errors: [`node "${id}" is not in the graph`], id };
  const copyId = uniqueNodeId(g, `${id}-copy`);
  const inEdges = g.edges.filter((e) => e.to === id && e.from !== id).map((e) => ({ ...e, to: copyId }));
  const selfEdges = g.edges.filter((e) => e.from === id && e.to === id).map((e) => ({ ...e, from: copyId, to: copyId }));
  const clone: GraphNode = {
    ...structuredClone(node),
    id: copyId,
    output: { ...structuredClone(node.output), files: nodeKind(node) === "agent" ? [`${copyId}.out`] : [] },
  };
  return { ...edit({ ...g, nodes: [...g.nodes, clone], edges: [...g.edges, ...inEdges, ...selfEdges] }), id: copyId };
}
