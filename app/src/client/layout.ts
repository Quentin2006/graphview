import dagre from "@dagrejs/dagre";
import type { Graph } from "../shared/types.ts";

export const NODE_W = 180;
export const NODE_H = 56;

/** Top-to-bottom auto layout. Returns top-left positions keyed by node id. */
export function layoutGraph(graph: Graph): Record<string, { x: number; y: number }> {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: 40, ranksep: 84, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) g.setNode(n.id, { width: NODE_W, height: NODE_H });
  for (const e of graph.edges) g.setEdge(e.from, e.to);
  dagre.layout(g);
  // dagre orders nodes horizontally; rows are set by depth from the sources so
  // every node sits as early as its inputs allow (dagre would sink them toward the sink).
  const depth: Record<string, number> = {};
  const parents = (id: string) => graph.edges.filter((e) => e.to === id).map((e) => e.from);
  const depthOf = (id: string): number =>
    (depth[id] ??= Math.max(-1, ...parents(id).map(depthOf)) + 1);
  const rows = new Map<number, string[]>();
  const pos: Record<string, { x: number; y: number }> = {};
  for (const n of graph.nodes) {
    const d = depthOf(n.id);
    rows.set(d, [...(rows.get(d) ?? []), n.id]);
    pos[n.id] = { x: g.node(n.id).x - NODE_W / 2, y: 20 + d * (NODE_H + 84) };
  }
  for (const ids of rows.values()) {
    ids.sort((a, b) => pos[a]!.x - pos[b]!.x);
    for (let i = 1; i < ids.length; i++) {
      const min = pos[ids[i - 1]!]!.x + NODE_W + 40;
      if (pos[ids[i]!]!.x < min) pos[ids[i]!]!.x = min;
    }
  }
  return pos;
}
