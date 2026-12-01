import dagre from "@dagrejs/dagre";
import type { Graph, GraphNode } from "../shared/types.ts";
import { hasExtraCardLine } from "./kinds.ts";
import { nodeShape, shapeTextInset } from "./shapes.ts";

export const NODE_W = 240;
/** Minimum card height (one-line title). */
export const NODE_H = 56;
export const NODE_GAP_X = 40;
export const ROW_GAP = 44;

const BASE_INSET = 12; // .node horizontal padding
const CHARS_PER_LINE = 28; // ~12.5px font in the title column of a 240px card
const CHAR_W = 240 / CHARS_PER_LINE;
const LINE_H = 17;
const CHROME_H = 18 + 2 + 2 + 13; // vertical padding + border + gap + status line
const DETAIL_H = 15; // one truncated mono line for command/kind details

/** Approximate rendered height of a card whose title wraps; shaped cards have less usable width. */
export function estimateNodeHeight(title: string, detail = false, node?: GraphNode): number {
  // Always count the card padding; shaped cards additionally reserve room for
  // their slanted sides / notch (see shapes.ts shapeTextInset).
  const inset = BASE_INSET + (node ? shapeTextInset(nodeShape(node)) : 0);
  const chars = Math.max(12, Math.floor((NODE_W - 2 * inset - 2) / CHAR_W));
  let lines = 0;
  for (const part of title.split("\n")) {
    // word-wrap estimate; overlong words break anywhere
    let cur = 0, n = 1;
    for (const w of part.split(/\s+/).filter(Boolean)) {
      let len = w.length;
      if (cur > 0 && cur + 1 + len <= chars) { cur += 1 + len; continue; }
      if (cur > 0) { n++; cur = 0; }
      while (len > chars) { n++; len -= chars; }
      cur = len;
    }
    lines += n;
  }
  return Math.max(NODE_H, Math.max(1, lines) * LINE_H + CHROME_H) + (detail ? DETAIL_H : 0);
}

/** Top-to-bottom auto layout. Returns top-left positions keyed by node id. */
export function layoutGraph(graph: Graph, extraDetailIds?: ReadonlySet<string>): Record<string, { x: number; y: number }> {
  const height: Record<string, number> = {};
  for (const n of graph.nodes) {
    height[n.id] = estimateNodeHeight(n.title, hasExtraCardLine(n) || !!extraDetailIds?.has(n.id), n);
  }
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: NODE_GAP_X, ranksep: ROW_GAP, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) g.setNode(n.id, { width: NODE_W, height: height[n.id]! });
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
    pos[n.id] = { x: g.node(n.id).x - NODE_W / 2, y: 0 };
  }
  // row y = cumulative max height of the rows above + gap, so tall cards never overlap the next row
  let y = 20;
  for (const d of [...rows.keys()].sort((a, b) => a - b)) {
    const ids = rows.get(d)!;
    for (const id of ids) pos[id]!.y = y;
    y += Math.max(...ids.map((id) => height[id]!)) + ROW_GAP;
  }
  for (const ids of rows.values()) {
    ids.sort((a, b) => pos[a]!.x - pos[b]!.x);
    for (let i = 1; i < ids.length; i++) {
      const min = pos[ids[i - 1]!]!.x + NODE_W + NODE_GAP_X;
      if (pos[ids[i]!]!.x < min) pos[ids[i]!]!.x = min;
    }
  }
  return pos;
}
