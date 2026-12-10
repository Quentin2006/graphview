import dagre, { type Graph as DagreGraph } from "@dagrejs/dagre";
import type { Graph, GraphEdge, GraphNode } from "../shared/types.ts";
import { withoutBackEdges } from "../shared/validate.ts";
import { hasExtraCardLine } from "./kinds.ts";
import { nodeShape, shapeTextInset } from "./shapes.ts";

export const NODE_W = 240;
/** Minimum card height (one-line title). */
export const NODE_H = 56;
export const NODE_GAP_X = 40;
export const ROW_GAP = 44;

/** dagre's order phase recurses once per rank and overflows the stack around 1800 nodes. */
export const MAX_DAGRE_NODES = 1500;

const BASE_INSET = 12; // .node horizontal padding (--card-inset default)
const MAX_TITLE_LINES = 2; // .node .tt is clamped with -webkit-line-clamp: 2
const CHARS_PER_LINE = 28; // ~12.5px font in the title column of a 240px card
const CHAR_W = 240 / CHARS_PER_LINE;
const LINE_H = 17;
const CHROME_H = 18 + 2 + 2 + 13; // vertical padding + border + gap + status line
const DETAIL_H = 15; // one truncated mono line for kind details

/** Approximate rendered height of a card whose title wraps; shaped cards have less usable width. */
export function estimateNodeHeight(title: string, detail: boolean | number = false, node?: GraphNode): number {
  // canvas.css sets --card-inset to the shape inset itself for shaped kinds,
  // and leaves it at the 12px default otherwise.
  const inset = (node ? shapeTextInset(nodeShape(node)) : 0) || BASE_INSET;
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
  // The title is visually clamped, so extra estimated lines reserve no space.
  lines = Math.min(lines, MAX_TITLE_LINES);
  return Math.max(NODE_H, Math.max(1, lines) * LINE_H + CHROME_H) + Number(detail) * DETAIL_H;
}

/** Kahn's algorithm: dagre's topsort recurses per rank and overflows on long chains. */
function topsortIterative(g: DagreGraph): string[] {
  const indegree = new Map<string, number>();
  for (const id of g.nodes()) indegree.set(id, g.predecessors(id)?.length ?? 0);
  const order = g.nodes().filter((id) => indegree.get(id) === 0);
  for (let i = 0; i < order.length; i++) {
    for (const next of g.successors(order[i]!) ?? []) {
      const left = indegree.get(next)! - 1;
      indegree.set(next, left);
      if (left === 0) order.push(next);
    }
  }
  return order;
}

/** Top-to-bottom layout. Both dagre and row depth see only the forward DAG. */
export function layoutGraph(graph: Graph, detailRows?: ReadonlyMap<string, number>,
  forward: readonly GraphEdge[] = withoutBackEdges(graph).edges): Record<string, { x: number; y: number }> {
  const height: Record<string, number> = {};
  for (const n of graph.nodes) {
    height[n.id] = estimateNodeHeight(n.title, detailRows?.get(n.id) ?? Number(hasExtraCardLine(n)), n);
  }
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: "TB", nodesep: NODE_GAP_X, ranksep: ROW_GAP, marginx: 20, marginy: 20 });
  g.setDefaultEdgeLabel(() => ({}));
  for (const n of graph.nodes) g.setNode(n.id, { width: NODE_W, height: height[n.id]! });
  const edges = forward.filter((e) => g.hasNode(e.from) && g.hasNode(e.to));
  for (const e of edges) g.setEdge(e.from, e.to);
  // Past the cap keep dagre's rank graph but lay rows out ourselves: dagre's
  // order phase and its recursive topsort overflow the stack on long chains.
  const useDagre = g.nodeCount() <= MAX_DAGRE_NODES;
  // An overlay can form a cycle from two individually valid DAGs. Prefer proposed edges (first).
  const dropCyclicEdges = (): void => {
    for (const e of g.edges()) g.removeEdge(e);
    for (const e of edges) {
      const seen = new Set<string>();
      const todo = [e.to];
      while (todo.length && !seen.has(e.from)) {
        const id = todo.pop()!;
        if (seen.has(id)) continue;
        seen.add(id);
        todo.push(...(g.successors(id) ?? []));
      }
      if (!seen.has(e.from)) g.setEdge(e.from, e.to);
    }
  };
  let order: string[];
  if (useDagre) {
    if (!dagre.graphlib.alg.isAcyclic(g)) dropCyclicEdges();
    dagre.layout(g);
    order = dagre.graphlib.alg.topsort(g);
  } else {
    order = topsortIterative(g);
    if (order.length < g.nodeCount()) {
      dropCyclicEdges();
      order = topsortIterative(g);
    }
  }
  const depth = new Map<string, number>();
  for (const id of order) {
    depth.set(id, Math.max(-1, ...(g.predecessors(id) ?? []).map((p) => depth.get(p)!)) + 1);
  }
  const rows = new Map<number, string[]>();
  const pos: Record<string, { x: number; y: number }> = {};
  for (const n of graph.nodes) {
    const d = depth.get(n.id)!;
    rows.set(d, [...(rows.get(d) ?? []), n.id]);
    pos[n.id] = { x: useDagre ? g.node(n.id).x - NODE_W / 2 : 0, y: 0 };
  }
  // row y = cumulative max height of the rows above + gap, so tall cards never overlap the next row
  let y = 20;
  for (const d of [...rows.keys()].sort((a, b) => a - b)) {
    const ids = rows.get(d)!;
    if (!useDagre) ids.forEach((id, i) => { pos[id]!.x = 20 + i * (NODE_W + NODE_GAP_X); });
    for (const id of ids) pos[id]!.y = y;
    y += Math.max(...ids.map((id) => height[id]!)) + ROW_GAP;
  }
  // Order each row by the centroid of its parents' (already separated) x, then
  // dagre x as tie-break. Dagre's x was optimized for its own stretched ranks;
  // our rows are longest-path ranks, so parent-centroid ordering reduces
  // crossings in the rows we actually draw. Rank pull-up is NOT done: under
  // longest-path ranks a parent always sits at r-1, so moving a node to r-1
  // would put it beside its own parent. See layout.test "longest-path lower bound".
  for (const d of [...rows.keys()].sort((a, b) => a - b)) {
    const ids = rows.get(d)!;
    const centroid = (id: string): number => {
      const parents = g.predecessors(id) ?? [];
      if (!parents.length) return pos[id]!.x;
      return parents.reduce((sum, p) => sum + (pos[p]?.x ?? pos[id]!.x), 0) / parents.length;
    };
    ids.sort((a, b) => centroid(a) - centroid(b) || pos[a]!.x - pos[b]!.x);
    for (let i = 1; i < ids.length; i++) {
      const min = pos[ids[i - 1]!]!.x + NODE_W + NODE_GAP_X;
      if (pos[ids[i]!]!.x < min) pos[ids[i]!]!.x = min;
    }
  }
  return pos;
}

/** Axis-aligned card rectangle in flow coordinates. */
export interface NodeRect { x: number; y: number; w: number; h: number }

/** Euclidean distance from a point to a rectangle (0 when inside). */
function rectDistance(px: number, py: number, r: NodeRect): number {
  const dx = Math.max(r.x - px, 0, px - (r.x + r.w));
  const dy = Math.max(r.y - py, 0, py - (r.y + r.h));
  return Math.hypot(dx, dy);
}

/**
 * Label anchor for a forward edge: sample the cubic bezier (vertical tangents
 * at both ends, like React Flow's) at t in {0.35, 0.5, 0.65} and keep the
 * point farthest from every node rect. Ties prefer t=0.5 (evaluated first).
 * Pure so Canvas and PlanDiagram share the same clearance behaviour.
 */
export function edgeLabelAnchor(sourceX: number, sourceY: number, targetX: number, targetY: number,
  rects: readonly NodeRect[]): { x: number; y: number } {
  const dy = Math.max(36, Math.abs(targetY - sourceY) / 2);
  const c1x = sourceX, c1y = sourceY + dy, c2x = targetX, c2y = targetY - dy;
  let best: { x: number; y: number } | null = null;
  let bestDist = -1;
  for (const t of [0.5, 0.35, 0.65]) {
    const u = 1 - t;
    const x = u * u * u * sourceX + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * targetX;
    const y = u * u * u * sourceY + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * targetY;
    const dist = rects.length ? Math.min(...rects.map((r) => rectDistance(x, y, r))) : Infinity;
    if (dist > bestDist) { bestDist = dist; best = { x, y }; }
  }
  return best!;
}
