/** Pure geometry for the per-kind node outlines and edge shapes. No React and no DOM here. */
import type { Graph, GraphEdge, GraphNode } from "../shared/types.ts";
import { nodeKind, type NodeKind } from "../shared/validate.ts";

/** Visual shape of an edge, decided from the graph (never from a color token). */
export type EdgeShape = "plain" | "fork" | "route" | "loop" | "join" | "milestone";

/**
 * Which shape an edge gets. Priority: loop > fork > route > into-join > into-milestone > plain.
 * A target node that is missing from the graph cannot be classified, so it stays plain.
 */
export function edgeShape(edge: GraphEdge, graph: Graph, isBack = false): EdgeShape {
  if (isBack) return "loop";
  if (edge.fork === true) return "fork";
  if (edge.route !== undefined) return "route";
  const target = graph.nodes.find((node) => node.id === edge.to);
  if (!target) return "plain";
  const kind = nodeKind(target);
  if (kind === "join") return "join";
  if (kind === "milestone") return "milestone";
  return "plain";
}

/** End cap / source cap vocabulary for an edge shape. */
export type EdgeCap = "arrow" | "open-chevron" | "merge-dot" | "tick" | "diamond" | "fork" | "none";
export type EdgePathKind = "bezier" | "smooth-step" | "loop";

/** Path geometry and caps for each edge shape. */
export function edgeShapeStyle(shape: EdgeShape): { path: EdgePathKind; startCap: EdgeCap; endCap: EdgeCap } {
  switch (shape) {
    case "fork": return { path: "smooth-step", startCap: "fork", endCap: "arrow" };
    case "loop": return { path: "loop", startCap: "none", endCap: "arrow" };
    case "route": return { path: "bezier", startCap: "diamond", endCap: "open-chevron" };
    case "join": return { path: "bezier", startCap: "none", endCap: "merge-dot" };
    case "milestone": return { path: "bezier", startCap: "none", endCap: "tick" };
    case "plain":
    default: return { path: "bezier", startCap: "none", endCap: "arrow" };
  }
}

/**
 * Tangent angles (degrees) at both ends of an edge path, from its first and
 * last coordinate pairs. A bezier leaves the source's bottom handle vertically,
 * so the start tangent is not the straight source-to-target line. Falls back
 * to that straight line when the path numbers are missing or degenerate.
 */
export function pathCapAngles(path: string, sourceX: number, sourceY: number, targetX: number, targetY: number): { startAngle: number; endAngle: number } {
  const fallback = Math.atan2(targetY - sourceY, targetX - sourceX) * 180 / Math.PI;
  const numbers = path.replace(/[^0-9.eE-]/g, " ").trim().split(/\s+/).filter(Boolean).map(Number);
  if (numbers.length < 4) return { startAngle: fallback, endAngle: fallback };
  const angle = (dx: number, dy: number) =>
    Number.isFinite(dx) && Number.isFinite(dy) && (dx !== 0 || dy !== 0) ? Math.atan2(dy, dx) * 180 / Math.PI : fallback;
  const n = numbers.length;
  return {
    startAngle: angle(numbers[2]! - numbers[0]!, numbers[3]! - numbers[1]!),
    endAngle: angle(numbers[n - 2]! - numbers[n - 4]!, numbers[n - 1]! - numbers[n - 3]!),
  };
}

/**
 * Outer width of a loop label: `.elabel { max-width: 220px }` in canvas.css
 * (border-box, so padding and border are included). Keep the two in sync.
 */
export const LOOP_LABEL_MAX_W = 220;
/** Half a label: the fit room a centered label needs past its channel. */
export const LOOP_LABEL_HALF_W = LOOP_LABEL_MAX_W / 2;
/** Clearance between a label and the card or the next label. */
export const LOOP_CHANNEL_GAP = 8;
/** Channel step, wider than a label so two loops at the same y cannot overlap. */
export const LOOP_CHANNEL_STEP = LOOP_LABEL_MAX_W + LOOP_CHANNEL_GAP;

/**
 * Dedicated side channel for the nth loop edge. Labels are centered on their
 * channel, so the first channel is half a label past the card and each next
 * one is a full label apart: labels never cover a card or each other.
 */
export const loopChannelX = (rightEdge: number, index: number): number =>
  rightEdge + LOOP_LABEL_HALF_W + LOOP_CHANNEL_GAP + index * LOOP_CHANNEL_STEP;

/**
 * Right-side flow px a fit must reserve past the rightmost card so every loop
 * channel and its centered label stay on screen: the outermost channel plus
 * half a label. Zero without loops.
 */
export const loopReserve = (loops: number): number => loops ? loopChannelX(0, loops - 1) + LOOP_LABEL_HALF_W : 0;

const n2 = (v: number) => Number(v.toFixed(2));

/**
 * Loop/back edge in its own side channel: exit the source's RIGHT side
 * horizontally, run vertically in the channel, enter the target's RIGHT side
 * horizontally (arrow points left). Source/target are right-side points
 * (right edge x, mid-height y). Orthogonal with rounded corners; the final
 * segment is an explicit `L` so cap-angle parsing sees the entry.
 */
export function loopEdgePath(sourceX: number, sourceY: number, targetX: number, targetY: number,
  channelX: number): [path: string, labelX: number, labelY: number] {
  const x = Math.max(channelX, sourceX + 24, targetX + 24);
  const dir = targetY >= sourceY ? 1 : -1;
  const dy = Math.abs(targetY - sourceY);
  const r = Math.max(2, Math.min(14, Math.abs(x - sourceX) / 2, Math.abs(x - targetX) / 2, dy > 0 ? dy / 2 : Infinity));
  const path = `M ${n2(sourceX)},${n2(sourceY)} H ${n2(x - r)} Q ${n2(x)},${n2(sourceY)} ${n2(x)},${n2(sourceY + dir * r)}`
    + ` V ${n2(targetY - dir * r)} Q ${n2(x)},${n2(targetY)} ${n2(x - r)},${n2(targetY)}`
    + ` L ${n2(targetX)},${n2(targetY)}`;
  return [path, x, (sourceY + targetY) / 2];
}

export type NodeShape = "rounded" | "square" | "hexagon" | "funnel" | "flag";

/** Shape of each kind. Agent stays the familiar rounded card; everything else reads by outline. */
const SHAPES: Record<NodeKind, NodeShape> = {
  agent: "rounded",
  condition: "hexagon",
  join: "funnel",
  milestone: "flag",
  subgraph: "square",
};

export function nodeShape(kind: NodeKind | GraphNode): NodeShape {
  const k = typeof kind === "string" ? kind : nodeKind(kind);
  return SHAPES[k] ?? "square"; // a removed legacy kind (e.g. "command") is drawn square
}

/**
 * Horizontal inset (px) from the card edge to the usable text column.
 * These are the same values the canvas uses for `--card-inset`, so wrapped
 * titles and the bottom status line always stay inside the outline.
 */
export function shapeTextInset(shape: NodeShape): number {
  switch (shape) {
    case "hexagon": return 32; // slanted walls reach x=24 at the top and bottom
    case "funnel": return 30; // bottom edge stops at x=28.8
    case "flag": return 36; // swallowtail notch cuts 34px into the right edge
    default: return 0;
  }
}

/** Horizontal half-width of the outline at a given y (y in card-local pixels). */
export function shapeHalfWidth(shape: NodeShape, w: number, h: number, y: number): number {
  const t = Math.max(0, Math.min(1, y / Math.max(1, h)));
  switch (shape) {
    case "hexagon": {
      // Slanted from the top/bottom inset to the pointed left/right ends at mid-height.
      const inset = Math.min(w * 0.1, h * 0.24);
      return (w / 2) - inset * Math.abs(t - 0.5) * 2;
    }
    case "funnel": return w / 2 - (w * 0.12) * t;
    case "flag": {
      // The swallowtail is deepest at mid-height and heals toward the corners.
      const notch = Math.min(w * 0.16, h * 0.34);
      return w / 2 - notch * Math.max(0, 1 - Math.abs(t - 0.5) * 4);
    }
    default: return w / 2;
  }
}

const n = (v: number) => Number(v.toFixed(2));

/**
 * SVG path for a node outline, in card-local coordinates (0,0 to w,h).
 * All shapes include (w/2, 0) and (w/2, h) on their boundary: that is where
 * React Flow's target/source handles sit, so edges meet the outline exactly.
 */
export function shapePath(shape: NodeShape, w: number, h: number): string {
  const W = Math.max(1, w), H = Math.max(1, h);
  switch (shape) {
    case "square":
      return `M2,0 H${n(W - 2)} Q${n(W)},0 ${n(W)},2 V${n(H - 2)} Q${n(W)},${n(H)} ${n(W - 2)},${n(H)} H2 Q0,${n(H)} 0,${n(H - 2)} V2 Q0,0 2,0 Z`;
    case "hexagon": {
      // Short vertical walls at the tips keep the polygon simple and the edge
      // endpoints stable; a gentle slope leaves the title clear of the sides.
      const tip = Math.min(W * 0.05, H * 0.16);
      const slope = Math.min(W * 0.1, H * 0.24);
      const mid = n(H / 2);
      return `M${n(slope)},0 H${n(W - slope)} L${n(W)},${n(mid - tip / 2)} V${n(mid + tip / 2)} L${n(W - slope)},${n(H)} H${n(slope)} L0,${n(mid + tip / 2)} V${n(mid - tip / 2)} Z`;
    }
    case "funnel": {
      // Wide top, narrow flat bottom; the halves slope symmetrically so the
      // top-centre handle and the bottom-centre handle both touch the outline.
      const cut = W * 0.12;
      return `M0,0 H${n(W)} L${n(W - cut)},${n(H)} H${n(cut)} Z`;
    }
    case "flag": {
      // Rectangle with a swallowtail cut into the right edge. The whole
      // outline is one closed subpath so fill and stroke follow the notch.
      const notch = Math.min(W * 0.16, H * 0.34);
      const mid = n(H / 2);
      return `M0,0 H${n(W)} V${n(mid - notch)} L${n(W - notch)},${n(mid)} L${n(W)},${n(mid + notch)} V${n(H)} H0 Z`;
    }
    case "rounded":
    default:
      return `M10,0 H${n(W - 10)} Q${n(W)},0 ${n(W)},10 V${n(H - 10)} Q${n(W)},${n(H)} ${n(W - 10)},${n(H)} H10 Q0,${n(H)} 0,${n(H - 10)} V10 Q0,0 10,0 Z`;
  }
}
