import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./canvas.css";
import {
  Background, BackgroundVariant, BaseEdge, Controls, EdgeLabelRenderer, Handle, MiniMap, Position, ReactFlow, ViewportPortal, getBezierPath, getSmoothStepPath,
  type EdgeProps, type NodeChangeset, type NodeProps, type Edge, type Node, type ReactFlowInstance, type Viewport,
} from "@xyflow/react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { GraphPrInfo, LiveInboxItem, LiveNode } from "../shared/runstate.ts";
import { backEdges, nodeKind } from "../shared/validate.ts";
import type { GraphDiff } from "../shared/graphdiff.ts";
import { NODE_W, edgeLabelAnchor, estimateNodeHeight, laneRootIds, layoutGraph, makeRectIndex, stableLayout } from "./layout.ts";
import { findNodes, nextFindIndex } from "./canvasFind.ts";
import { computeBands, type BandGroup } from "./bands.ts";
import { edgeShape, edgeShapeStyle, loopChannelX, loopEdgePath, loopReserve, nodeShape, pathCapAngles, shapePath, type EdgeShape, type NodeShape } from "./shapes.ts";
import { ST, displayStatus, heldByArchitect, isHeldStatus, statusShort, type DisplayStatus, type RunNodeStatus } from "./status.ts";
import { attemptLabel, branchTint, conditionChoice, edgeStroke, loopPassLabel, kindGlyph, kindLabel, routeEdgeState, routeEdgeStyle, safeWorkspaces, shortFileLabel, usageTitle, type LiveConditionFields } from "./kinds.ts";
import { diffBackEdges, diffLegend, edgeDiffStatus, mergeForDiff, nodeDecoration, type DiffStatus } from "./proposalDiff.ts";
import { effectiveIsolation } from "./container.ts";

type Statuses = Record<string, RunNodeStatus>;
/** One item of the card's second line; items render joined by " · ". */
interface MetaItem { t: string; cls?: string; title?: string }
interface NodeData extends Record<string, unknown> {
  title: string; status: DisplayStatus; selected: boolean; glyph: string; meta: MetaItem[];
  choice: string; kind: string; shape: NodeShape; tint: string;
  /** Set only in diff mode. */
  diffStatus?: DiffStatus; diffTag?: string; diffDetail?: string;
  /** Isolation badge shown on host-isolation nodes. */
  isolation?: "container" | "host";
  /** Canvas find highlight. */
  find?: "match" | "active";
}
interface EdgeData extends Record<string, unknown> {
  label: string; dashed: boolean; hot: boolean; fork: boolean; shape: EdgeShape; diffStatus?: DiffStatus;
  /** Route name on an edge leaving a condition. */
  route?: string;
  /** Loop side channel x and the right-side entry/exit points (flow coords). */
  loopX?: number;
  loopFromX?: number; loopFromY?: number; loopToX?: number; loopToY?: number;
  loopLabel?: string;
  /** Plain/fork file labels render only when revealed (selected/hovered endpoint, or zoom >= 1.2); route/loop labels always render. */
  showLabel?: boolean;
  /** Clearance-chosen label anchor for forward edges (flow coords). */
  labelX?: number; labelY?: number;
  /** Visual state of a route edge after the condition chose a route. */
  routeState?: "chosen" | "not-chosen" | "pending";
  /** Failure edge: live only when the source failed. */
  failure?: boolean;
}

/** SVG viewbox height for shaped outlines; preserveAspectRatio=none maps it to the real card height. */
const SHAPE_VIEW_H = 100;

function GNode({ data }: NodeProps<Node<NodeData>>) {
  const st = ST[data.status]!;
  const diff = data.diffStatus;
  const shaped = data.shape !== "rounded";
  return (
    <div className={"node kind-" + data.shape + " " + data.status + (data.selected ? " sel" : "") + (data.tint ? " tinted" : "") + (diff ? " diff-" + diff : "") + (data.find ? " find-" + data.find : "")}
      style={data.tint ? { "--branch": data.tint } as React.CSSProperties : undefined}>
      {shaped && (
        <svg className="shape" viewBox={`0 0 ${NODE_W} ${SHAPE_VIEW_H}`} preserveAspectRatio="none" aria-hidden="true">
          <path className="ring" d={shapePath(data.shape, NODE_W, SHAPE_VIEW_H)} />
          <path className="outline" d={shapePath(data.shape, NODE_W, SHAPE_VIEW_H)} />
        </svg>
      )}
      <Handle type="target" position={Position.Top} />
      {data.diffTag && <span className={"difftag " + diff}>{data.diffTag}</span>}
      {data.isolation === "host" && <span className="iso-tag" title="Runs on the host, without a container">{data.diffStatus ? "⚠ host" : "Host"}</span>}
      {(data.status === "attention" || isHeldStatus(data.status)) && (
        <span className="bang" role="img" aria-label={st.label}>
          <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
            <path d="M6 1.5v5.2" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" fill="none" />
            <circle cx="6" cy="9.6" r="1.1" fill="currentColor" />
          </svg>
        </span>
      )}
      <div className="t">
        <i className={"dot " + data.status} style={{ background: diff === "unchanged" ? "var(--muted)" : st.color }} />
        {data.glyph && <span className="kg" title={data.kind}>{data.glyph}</span>}
        <span className="tt" title={data.title}>{data.title}</span>
      </div>
      {data.meta.length > 0 && (
        <div className="detail mono meta" title={data.meta.map((m) => m.t).join(" · ")}>
          {data.meta.map((m, i) => <span key={i} className={m.cls} title={m.title}>{m.t}</span>)}
        </div>
      )}
      {data.choice && <div className="detail mono route-choice" title={data.choice}>{data.choice}</div>}
      {data.diffDetail && <div className="detail mono diff-fields" title={data.diffDetail}>{data.diffDetail}</div>}
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

/** Inline SVG caps, so every cap uses exactly the same color as its line in all states. */
function EdgeCaps({ shape, stroke, sourceX, sourceY, targetX, targetY, path }: {
  shape: EdgeShape; stroke: string; sourceX: number; sourceY: number; targetX: number; targetY: number; path: string;
}) {
  const caps = edgeShapeStyle(shape);
  // Both cap angles follow the actual path tangents, not the straight handle line.
  const { startAngle, endAngle: angle } = pathCapAngles(path, sourceX, sourceY, targetX, targetY);
  const capStyle = { stroke, fill: "none", strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <g className="edge-cap" aria-hidden="true" pointerEvents="none">
      {caps.startCap === "fork" && (
        <g transform={`translate(${sourceX + (targetX - sourceX) * 0.12},${sourceY + (targetY - sourceY) * 0.12})`}>
          <circle cx="0" cy="0" r="3.4" fill="var(--bg)" stroke={stroke} strokeWidth={1.4} />
          <path d="M-2.2,-3.2 v-4 M2.2,-3.2 v-4" stroke={stroke} strokeWidth={1.2} fill="none" strokeLinecap="round" />
        </g>
      )}
      {caps.startCap === "diamond" && (
        <g transform={`translate(${sourceX},${sourceY}) rotate(${startAngle})`}>
          <path d="M5,0 L0,-4 L-5,0 L0,4 Z" fill="var(--bg)" stroke={stroke} strokeWidth={1.3} />
        </g>
      )}
      {caps.endCap !== "none" && (
        <g transform={`translate(${targetX},${targetY}) rotate(${angle})`}>
          {caps.endCap === "arrow" && <path d="M-7,-3.4 L0,0 L-7,3.4 Z" fill={stroke} stroke={stroke} strokeWidth={0.6} strokeLinejoin="round" />}
          {caps.endCap === "open-chevron" && <path d="M-8,-5 L0,0 L-8,5" {...capStyle} strokeWidth={1.8} />}
          {caps.endCap === "merge-dot" && <circle cx="0" cy="0" r="4.2" fill={stroke} stroke={stroke} strokeWidth={1} />}
          {caps.endCap === "tick" && <path d="M0,-7 V7" {...capStyle} strokeWidth={2.2} />}
        </g>
      )}
    </g>
  );
}

function GEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data }: EdgeProps<Edge<EdgeData>>) {
  const d = data!;
  const caps = edgeShapeStyle(d.shape);
  const isLoop = d.shape === "loop" && d.loopX !== undefined;
  // Loop edges run in the side channel between the cards' right sides, not
  // between the RF bottom/top handles (which stay for forward edges).
  const loopFrom = isLoop ? { x: d.loopFromX ?? sourceX, y: d.loopFromY ?? sourceY } : null;
  const loopTo = isLoop ? { x: d.loopToX ?? targetX, y: d.loopToY ?? targetY } : null;
  const [path, loopLx, loopLy] = isLoop ? loopEdgePath(loopFrom!.x, loopFrom!.y, loopTo!.x, loopTo!.y, d.loopX!)
    : caps.path === "smooth-step"
    ? getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 12 })
    : getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const lx = isLoop ? loopLx : d.labelX ?? loopLx;
  const ly = isLoop ? loopLy : d.labelY ?? loopLy;
  const style = d.route === undefined
    ? edgeStroke(d.fork, d.hot)
    : routeEdgeStyle(d.routeState ?? "pending", d.hot, d.fork);
  const routeDim = d.routeState === "not-chosen";
  const failure = d.failure === true && !d.hot;
  const plainLabel = !d.hot && !d.fork && !d.failure && d.route === undefined && d.shape !== "loop" && !(d.diffStatus && d.diffStatus !== "unchanged");
  const diffColors: Record<DiffStatus, string> = {
    added: "var(--add)", removed: "var(--del)", changed: "var(--attention)", unchanged: "var(--edge)",
  };
  const diffStroke = d.diffStatus && d.diffStatus !== "unchanged" ? diffColors[d.diffStatus] : undefined;
  // Pending routes read solid accent at rest (Canvas override; kinds.ts untouched,
  // hot/selection and diff states keep precedence). Loops are amber dashed.
  const pendingRoute = d.route !== undefined && d.routeState === "pending" && !d.hot && !diffStroke;
  const stroke = diffStroke ?? (d.shape === "loop" ? "var(--attention)" : failure ? "var(--attention)" : pendingRoute ? "var(--accent)" : style.stroke);
  const width = diffStroke || d.shape === "loop" ? 1.8 : failure ? 1.5 : pendingRoute ? 1.5 : style.width;
  const dash = d.shape === "loop" && !diffStroke ? "5 4"
    : failure ? "5 4"
    : pendingRoute ? undefined
    : (d.dashed || d.diffStatus === "removed") ? "4 4" : undefined;
  const opacity = d.diffStatus === "unchanged" ? 0.45 : "opacity" in style ? style.opacity : 1;
  const labelText = d.loopLabel ?? d.route ?? (d.label ? shortFileLabel(d.label) : d.label);
  const shownLabel = d.shape === "loop" && labelText && !/^[↶↩]/.test(labelText) ? `↩ ${labelText}` : labelText;
  return (
    <>
      <BaseEdge path={path}
        className={d.fork ? "fork" : undefined}
        style={{ stroke, strokeWidth: width, strokeDasharray: dash, opacity }} />
      <g opacity={opacity}>
        <EdgeCaps shape={d.shape} stroke={stroke}
          sourceX={loopFrom?.x ?? sourceX} sourceY={loopFrom?.y ?? sourceY}
          targetX={loopTo?.x ?? targetX} targetY={loopTo?.y ?? targetY} path={path} />
      </g>
      {d.showLabel !== false && (d.loopLabel || d.route !== undefined || d.label) && (
        <EdgeLabelRenderer>
          <div className={"elabel" + (plainLabel ? " plain" : "") + (d.hot ? " hot" : "") + (d.fork && !d.hot ? " fork" : "")
            + (d.failure ? " failure" : "")
            + (d.route !== undefined ? " route" : "") + (d.routeState === "chosen" ? " chosen" : "") + (routeDim ? " dim" : "")
            + (d.shape === "loop" ? " loop" : "")
            + (d.diffStatus ? " diff-" + d.diffStatus : "")}
            style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}
            title={d.shape === "loop" ? shownLabel : d.route !== undefined ? `route: ${d.route}` : d.label || undefined}>
            {shownLabel}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

const nodeTypes = { g: GNode };
const edgeTypes = { g: GEdge };
export type Selection = { type: "architect" } | { type: "node"; id: string };
export type CanvasMode = "current" | "proposed";
/** Minimap/loop-aware fit padding (see fitPadding in Canvas); shared with App's proposed-mode fit. */
export type FitPadding = number | { top: number; bottom: number; left: number; right: number };

/**
 * Fit padding for the canvas. Phone width uses a uniform 16 base (the desktop
 * minZoom would clamp a fit otherwise); desktop adds top room for loop labels
 * and the minimap's footprint. Both reserve the loop side channels on the
 * right, since loops are drawn past the rightmost card at every width.
 */
export function canvasFitPadding(narrow: boolean, loops: number, minimapShown: boolean): { top: number; bottom: number; left: number; right: number } {
  if (narrow) return { top: 16, bottom: 16, left: 16, right: 16 + loopReserve(loops) };
  return { top: loops ? 32 : 24, bottom: minimapShown ? 140 : 24, left: 24,
    // 226 = minimap width 170 + its margin-right 56 (canvas.css), so fitted content clears it.
    right: (minimapShown ? 226 : 24) + loopReserve(loops) };
}

type XY = { x: number; y: number };
const POS_PREFIX = "graphview:pos:";
/** A lasso rect must grow past this (px from its start) before release replaces the refs. */
const BOX_DRAG_MIN = 5;

/** Stored drag positions for one graph, pruned to ids that graph still has. */
function loadOverrides(key: string, ids: ReadonlySet<string>): Record<string, XY> {
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "{}") as Record<string, XY>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, XY> = {};
    for (const [id, p] of Object.entries(parsed)) {
      if (ids.has(id) && Number.isFinite(p?.x) && Number.isFinite(p?.y)) out[id] = { x: p.x, y: p.y };
    }
    return out;
  } catch { return {}; }
}

/** Read-only canvas: the graph is the Architect's design; status colors come from the live run. */
export function Canvas({ graph, statuses, selection, onSelect, referencedIds = [], onToggleRef, onSetRefs, graphKey, live, attention, legacy, diff, mode = "current", onModeChange, minimapPref = "auto", showEdgeLabels = true, sidebarCollapsed, sharedFitPaddingRef }: {
  graph: Graph; statuses: Statuses; selection: Selection; onSelect: (s: Selection) => void;
  referencedIds?: string[]; onToggleRef?: (id: string) => void;
  /** Bulk-replace the referenced set (selection-box result). Absent: no lasso/selectable. */
  onSetRefs?: (ids: string[]) => void;
  /** "<projectId>/<graphName>" (full "graphview:pos:…" key also accepted): scopes persisted drag positions. */
  graphKey?: string;
  /** Optional live run state: supplies the current attempt on node cards. */
  live?: { nodes: Record<string, LiveNode & LiveConditionFields>; graphPr?: GraphPrInfo; inbox?: LiveInboxItem[] } | null;
  /** Node ids waiting for the user (open question or held command): shown with a '!' badge. */
  attention?: Record<string, boolean>;
  legacy?: string;
  /** Current graph for comparison. When given, the canvas is in proposal-diff mode. */
  diff?: { current: Graph; proposalGraph: Graph; diff: GraphDiff } | null;
  mode?: CanvasMode;
  onModeChange?: (mode: CanvasMode) => void;
  /** Minimap pref (graphview:minimap): "auto" shows it only on graphs with >6 nodes. */
  minimapPref?: "auto" | "on" | "off";
  /** Edge-label pref (graphview:edgelabels): false hides route, loop and plain labels. */
  showEdgeLabels?: boolean;
  /** Desktop sidebar state: a toggle refits the view (the canvas width changed). */
  sidebarCollapsed?: boolean;
  /** App-owned ref kept current with fitPadding, so fits outside the canvas (proposed mode) clear the minimap/loops too. */
  sharedFitPaddingRef?: { current: FitPadding };
}) {
  const current = diff?.current;
  const proposed = diff?.proposalGraph;
  const changes = diff?.diff;
  const inDiff = mode === "proposed" && !!(current && proposed && changes);
  const shown = useMemo(() => inDiff ? mergeForDiff(current!, proposed!, changes!) : graph,
    [inDiff, current, proposed, changes, graph]);
  const workspaces = useMemo(() => safeWorkspaces(inDiff ? proposed! : shown), [shown, inDiff, proposed]);
  const loops = useMemo(() => inDiff ? diffBackEdges(current!, proposed!, shown) : backEdges(shown), [inDiff, current, proposed, shown]);
  const loopIndices = useMemo(() => new Map(loops.map((edge, index) => [edge, index])), [loops]);
  const decorations = useMemo(() => new Map(changes?.nodes.map((n) => [n.id, nodeDecoration(n)])), [changes]);
  const architectHeld = heldByArchitect(live?.inbox);
  // Workspace line only on the lane root: first node per workspace in topo order.
  const laneRoots = useMemo(() => laneRootIds(shown.nodes, shown.edges, loopIndices, workspaces?.workspaceOf ?? {}),
    [shown, loopIndices, workspaces]);
  // Card line 2 (canvas-only composition; kinds.ts helpers keep their panel semantics):
  // [lane-root workspace | join mode | milestone "needs approval"] + status word (non-default
  // only) + attempt/PR/budget. No kind word, no condition route list, no milestone "graph PR".
  const metaOf = (n: GraphNode): MetaItem[] => {
    const items: MetaItem[] = [];
    const ws = workspaces?.workspaceOf[n.id] ?? "main";
    if (laneRoots.has(n.id) && ws !== "main") items.push({ t: ws, cls: "ws", title: `workspace ${ws}` });
    const kind = nodeKind(n);
    if (kind === "join") items.push({ t: n.join?.mode === "pick-one" ? "pick one" : "merge all" });
    // Every milestone is an approval gate by design (the old approve flag was removed from the model).
    if (kind === "milestone")
      items.push({ t: "needs approval" });
    const deco = inDiff ? decorations?.get(n.id) : undefined;
    const dstat = inDiff ? "waiting" : displayStatus(statuses[n.id] ?? "waiting", attention?.[n.id]);
    const word = deco ? deco.status : dstat !== "waiting" ? statusShort(dstat, !inDiff && architectHeld.has(n.id)) : "";
    if (word) items.push({ t: word, title: dstat === "held" || dstat === "needs-user" ? (architectHeld.has(n.id) && !inDiff ? "Held while the Architect handles it" : undefined) : undefined });
    const att = inDiff ? null : attemptLabel(live?.nodes[n.id] ?? null);
    if (att) items.push({ t: att });
    const pr = !inDiff && n.kind === "milestone" ? live?.graphPr?.state : undefined;
    if (pr) items.push({ t: `PR ${pr}`, cls: `pr-tag pr-${pr}`, title: `Pull request: ${pr}` });
    const budget = inDiff ? undefined : live?.nodes[n.id]?.budget;
    if (budget) items.push({ t: budget === "warn" ? "token budget" : "token stop", cls: `pr-tag budget-${budget}`, title: usageTitle(live?.nodes[n.id]?.usage) || undefined });
    return items;
  };
  const metaById = new Map(shown.nodes.map((n) => [n.id, metaOf(n)]));
  const detailRows = new Map(shown.nodes.map((n) => [n.id,
    Number((metaById.get(n.id)?.length ?? 0) > 0)
    + Number(inDiff ? !!decorations.get(n.id)?.detail : n.kind === "condition" && !!live?.nodes[n.id]?.route),
  ]));
  const detailKey = JSON.stringify([...detailRows]);
  // Layout heights use structural rows only: live status/attempt/budget words
  // grow a card in place instead of re-running dagre on every SSE update. The
  // 44px row gap absorbs the one extra detail line when a live word appears.
  const layoutDetailRows = new Map(shown.nodes.map((n) => {
    const ws = workspaces?.workspaceOf[n.id] ?? "main";
    const kind = nodeKind(n);
    const structural = (laneRoots.has(n.id) && ws !== "main") || kind === "join" || kind === "milestone"
      || (inDiff && !!decorations.get(n.id));
    return [n.id, Number(structural) + Number(inDiff && !!decorations.get(n.id)?.detail)] as const;
  }));
  const layoutDetailKey = JSON.stringify([...layoutDetailRows]);
  // Dragged positions are a per-browser view preference: merged over layoutGraph(),
  // persisted under graphKey, never written into the Graph. Locked in diff mode,
  // on legacy graphs, and while any node is running.
  const storageKey = !graphKey ? `${POS_PREFIX}${shown.name}`
    : graphKey.startsWith(POS_PREFIX) ? graphKey : `${POS_PREFIX}${graphKey}`;
  const nodeIdsKey = shown.nodes.map((n) => n.id).join("\u0000");
  const shownIds = useMemo(() => new Set(nodeIdsKey ? nodeIdsKey.split("\u0000") : []), [nodeIdsKey]);
  const dragEnabled = mode === "current" && !inDiff && !legacy
    && !Object.values(statuses).some((s) => s === "running");
  const [overrides, setOverrides] = useState<Record<string, XY>>(() => loadOverrides(storageKey, shownIds));
  const [loadedKey, setLoadedKey] = useState(storageKey);
  if (loadedKey !== storageKey) {
    setLoadedKey(storageKey);
    setOverrides(loadOverrides(storageKey, shownIds));
  }
  const effectiveOverrides = useMemo<Record<string, XY>>(() => {
    const out: Record<string, XY> = {};
    if (!inDiff) {
      for (const [id, p] of Object.entries(overrides)) if (shownIds.has(id)) out[id] = p;
    }
    return out;
  }, [overrides, shownIds, inDiff]);
  const hasOverrides = Object.keys(effectiveOverrides).length > 0;
  useEffect(() => {
    if (inDiff) return;
    const pruned: Record<string, XY> = {};
    for (const [id, p] of Object.entries(overrides)) if (shownIds.has(id)) pruned[id] = p;
    try {
      if (!Object.keys(pruned).length) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, JSON.stringify(pruned));
    } catch { /* storage unavailable: overrides stay in memory */ }
  }, [overrides, shownIds, storageKey, inDiff]);

  // Incremental layout: keep nodes that were already on screen where they were
  // when the graph gains or loses a node, instead of re-laying out everything.
  const layoutKey = `${graphKey ?? shown.name}|${inDiff ? "diff" : "current"}`;
  const prevLayout = useRef<{ key: string; positions: Record<string, XY> }>({ key: "", positions: {} });
  const positions = useMemo(() => {
    const next = layoutGraph(shown, layoutDetailRows, shown.edges.filter((e) => !loopIndices.has(e)));
    const prev = prevLayout.current;
    const useStable = !inDiff && prev.key === layoutKey && Object.keys(prev.positions).length > 0;
    // Place new nodes against where cards actually are (drag overrides merged in),
    // then restore pre-existing nodes to their pure layout spots: overrides stay an
    // overlay, so Reset layout / diff mode still fall back to layoutGraph positions.
    const placed = useStable
      ? stableLayout(next, { ...prev.positions, ...effectiveOverrides }, shown, layoutDetailRows) : next;
    const settled = useStable ? { ...placed } : placed;
    if (useStable) for (const id of Object.keys(effectiveOverrides)) {
      if (prev.positions[id]) settled[id] = { ...prev.positions[id]! };
    }
    prevLayout.current = { key: layoutKey, positions: settled };
    return settled;
  }, [shown, layoutDetailKey, loopIndices, layoutKey, inDiff]); // eslint-disable-line react-hooks/exhaustive-deps
  const rightEdge = Math.max(0, ...Object.values(positions).map(({ x }) => x + NODE_W));
  const selId = selection.type === "node" ? selection.id : null;
  const refSet = new Set(referencedIds);
  const status = (id: string): RunNodeStatus => statuses[id] ?? "waiting";

  // React Flow 13 drops the handle bounds when a controlled node is replaced without its
  // measurements. Carry them forward so status and selection updates don't erase edges.
  const [measurements, setMeasurements] = useState<Record<string, NonNullable<Node["measured"]>>>({});
  // Live node-drag preview: positions from dragging:true changes, rAF-throttled into state
  // (controlled nodes are rebuilt from props each render, which would fight RF's internal drag).
  const [dragPos, setDragPos] = useState<Record<string, XY>>({});
  const pendingDrag = useRef<Record<string, XY>>({});
  const dragRaf = useRef<number | null>(null);
  // Edge labels are screen-space (EdgeLabelRenderer), so CSS counter-sizes them by --rf-zoom.
  const canvasRef = useRef<HTMLDivElement>(null);
  const zoomRaf = useRef<number | null>(null);
  const pendingZoom = useRef(1);
  useEffect(() => () => {
    if (dragRaf.current !== null) cancelAnimationFrame(dragRaf.current);
    if (zoomRaf.current !== null) cancelAnimationFrame(zoomRaf.current);
  }, []);
  // Zoom >= 1.2 reveals hidden plain/fork edge labels (edge data, see edges below).
  // React bails out when nothing changes, so this re-renders only at threshold crossings.
  const [zoomBig, setZoomBig] = useState(false);
  const [hoverId, setHoverId] = useState<string | null>(null);
  const onViewportMove = useCallback((_event: MouseEvent | TouchEvent | null, viewport: Viewport) => {
    pendingZoom.current = viewport.zoom;
    if (zoomRaf.current === null) {
      zoomRaf.current = requestAnimationFrame(() => {
        zoomRaf.current = null;
        canvasRef.current?.style.setProperty("--rf-zoom", String(pendingZoom.current));
        setZoomBig(pendingZoom.current >= 1.2);
      });
    }
  }, []);
  useEffect(() => { if (!dragEnabled) { pendingDrag.current = {}; setDragPos({}); } }, [dragEnabled]);
  // Selection box (lasso) stash. Root cause of the lost selection: in controlled mode RF emits
  // select changes via onNodesChange and expects the parent to apply them; ignoring them left
  // RF's store (what onSelectionChange reads) at the old props selection forever, so the stash
  // stayed empty and release committed []. The select changes are a diff against the props
  // selection at drag start, so each changeset is applied to that base to get the rect contents.
  // Nothing commits to the referenced set until release (onSelectionEnd, or the window mouseup
  // fallback for releases outside the canvas); a release that never grew past the threshold
  // restores the pre-drag refs instead of wiping them.
  const referencedIdsRef = useRef(referencedIds);
  referencedIdsRef.current = referencedIds;
  const selIdRef = useRef(selId);
  selIdRef.current = selId;
  const boxSelecting = useRef(false);
  const boxIds = useRef<string[] | null>(null);
  const boxBase = useRef<string[]>([]);
  const boxPreRefs = useRef<string[]>([]);
  const boxStart = useRef<{ x: number; y: number } | null>(null);
  const boxFar = useRef(false);
  const endBoxSelection = useCallback((x?: number, y?: number) => {
    if (!boxSelecting.current) return;
    const start = boxStart.current;
    if (x !== undefined && y !== undefined && start && Math.hypot(x - start.x, y - start.y) > BOX_DRAG_MIN) boxFar.current = true;
    boxSelecting.current = false;
    boxStart.current = null;
    let ids = boxIds.current;
    boxIds.current = null;
    const far = boxFar.current;
    boxFar.current = false;
    if (ids === null) {
      // No select changes ever arrived (empty rect): a far drag means "nothing in rect".
      if (!far) return;
      ids = [];
    }
    onSetRefs?.(far ? ids : boxPreRefs.current);
  }, [onSetRefs]);
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const start = boxStart.current;
      if (boxSelecting.current && start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > BOX_DRAG_MIN) boxFar.current = true;
    };
    const onUp = (e: MouseEvent) => endBoxSelection(e.clientX, e.clientY);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => { window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
  }, [endBoxSelection]);
  const onNodesChange = (changes: NodeChangeset<Node<NodeData>>) => {
    const dimensions = changes.getByType("dimensions");
    if (dimensions.length) {
      setMeasurements((previous) => {
        const next = { ...previous };
        let changed = false;
        for (const { id, dimensions: size } of dimensions) {
          if (size && (next[id]?.width !== size.width || next[id]?.height !== size.height)) {
            next[id] = size;
            changed = true;
          }
        }
        return changed ? next : previous;
      });
    }
    // Lasso stash only (never setRefs here): apply each select changeset to the pre-drag base.
    if (boxSelecting.current) {
      const selects = changes.getByType("select");
      if (selects.length) {
        const set = new Set(boxBase.current);
        for (const c of selects) { if (c.selected) set.add(c.id); else set.delete(c.id); }
        boxIds.current = [...set].filter((id) => shownIds.has(id));
      }
    }
    if (!dragEnabled) return;
    const positions = changes.getByType("position");
    if (!positions.length) return;
    const live = positions.filter((c) => c.dragging === true);
    if (live.length) {
      for (const c of live) {
        const p = c.position ?? c.positionAbsolute;
        if (p && shownIds.has(c.id)) pendingDrag.current[c.id] = { x: p.x, y: p.y };
      }
      if (dragRaf.current === null) {
        dragRaf.current = requestAnimationFrame(() => {
          dragRaf.current = null;
          setDragPos({ ...pendingDrag.current });
        });
      }
    }
    const finals = positions.filter((c) => c.dragging === false);
    if (!finals.length) return;
    if (dragRaf.current !== null) { cancelAnimationFrame(dragRaf.current); dragRaf.current = null; }
    pendingDrag.current = {};
    setDragPos({});
    setOverrides((previous) => {
      const next = { ...previous };
      for (const c of finals) {
        const p = c.position ?? c.positionAbsolute;
        if (p && shownIds.has(c.id)) next[c.id] = { x: p.x, y: p.y };
      }
      return next;
    });
  };
  // Selection box only: clicks also change React Flow's internal selection, and
  // those must not replace the referenced set (plain click selects, meta-click toggles).
  // Stash-only fallback source (the store lags the props in controlled mode, so the select
  // changes above are authoritative); the commit happens on release in endBoxSelection.
  const onSelectionChange = useCallback(({ nodes: selectedNodes }: { nodes: Node<NodeData>[] }) => {
    if (!boxSelecting.current || boxIds.current !== null) return;
    boxIds.current = selectedNodes.map((n) => n.id).filter((id) => id !== selIdRef.current || boxBase.current.includes(id));
  }, []);
  const onSelectionStart = useCallback((event: { clientX: number; clientY: number }) => {
    boxSelecting.current = true;
    boxIds.current = null;
    boxPreRefs.current = [...referencedIdsRef.current];
    boxBase.current = selIdRef.current && !referencedIdsRef.current.includes(selIdRef.current)
      ? [...referencedIdsRef.current, selIdRef.current] : [...referencedIdsRef.current];
    boxStart.current = { x: event.clientX, y: event.clientY };
    boxFar.current = false;
  }, []);
  const onSelectionEnd = useCallback((event?: { clientX: number; clientY: number }) => {
    endBoxSelection(event?.clientX, event?.clientY);
  }, [endBoxSelection]);
  // Camera moves animate via RF's built-in duration (fitView only: Controls zoom
  // buttons expose no duration prop) — 0 under prefers-reduced-motion.
  const [reduceMotion, setReduceMotion] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onChange = () => setReduceMotion(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const camDuration = reduceMotion ? 0 : 350;
  // Phone width: the minimap padding below is wasted (minimap hidden on phones).
  // minZoom stays 0.1 at every width — a higher desktop floor clamped fitView (Q-102).
  const [narrow, setNarrow] = useState(() =>
    typeof window !== "undefined" && window.matchMedia("(max-width: 759px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 759px)");
    const onChange = () => setNarrow(mq.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const rfRef = useRef<ReactFlowInstance<Node<NodeData>, Edge<EdgeData>> | null>(null);
  // Canvas find (Cmd/Ctrl+F): matches node id, title, kind and status.
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [findIndex, setFindIndex] = useState(-1);
  const findInputRef = useRef<HTMLInputElement>(null);
  const findList = useMemo(() => shown.nodes.map((n) => ({
    id: n.id, title: n.title, kind: kindLabel(n),
    status: inDiff ? "waiting" : displayStatus(status(n.id), attention?.[n.id]),
  })), [shown, statuses, attention, inDiff]); // eslint-disable-line react-hooks/exhaustive-deps
  const matches = useMemo(() => findNodes(findList, findQuery), [findList, findQuery]);
  // -1 until the first Enter: every match is highlighted, none is active yet.
  const activeIndex = matches.length && findIndex >= 0 ? ((findIndex % matches.length) + matches.length) % matches.length : -1;
  const activeMatch = activeIndex >= 0 ? matches[activeIndex]! : null;
  const matchSet = new Set(matches);
  const nodes: Node<NodeData>[] = shown.nodes.map((n: GraphNode) => {
    const workspace = workspaces?.workspaceOf[n.id] ?? "main";
    const choice = !inDiff && n.kind === "condition" ? conditionChoice(live?.nodes[n.id]) : null;
    const choiceText = choice ? `Chosen: ${choice.route}${choice.reason ? ` — ${choice.reason}` : ""}` : "";
    const deco = inDiff ? decorations?.get(n.id) : undefined;
    return {
      id: n.id, type: "g", position: dragPos[n.id] ?? effectiveOverrides[n.id] ?? positions[n.id]!,
      selected: selId === n.id || refSet.has(n.id),
      data: {
        title: n.title, status: inDiff ? "waiting" : displayStatus(status(n.id), attention?.[n.id]),
        selected: selId === n.id || refSet.has(n.id),
        glyph: kindGlyph(n), meta: metaById.get(n.id) ?? [], choice: choiceText,
        kind: kindLabel(n), shape: nodeShape(n),
        tint: inDiff ? "" : branchTint(workspace, workspaces),
        diffStatus: deco?.status, diffTag: deco?.tag, diffDetail: deco?.detail,
        isolation: effectiveIsolation(n) === "host" ? "host" : undefined,
        find: activeMatch === n.id ? "active" : matchSet.has(n.id) ? "match" : undefined,
      },
      initialWidth: NODE_W, initialHeight: estimateNodeHeight(n.title, detailRows.get(n.id), n),
      measured: measurements[n.id], draggable: dragEnabled, connectable: false,
    };
  });
  // Effective rects (layout + drag overrides/preview) drive loop channels and
  // label clearance, so both follow a dragged card instead of the stale layout.
  // Memoized on the geometry inputs, so ordinary re-renders (selection,
  // hover) do not rebuild rects, the grid index, or the edge anchors.
  const rects = useMemo(() => shown.nodes.map((n) => {
    const p = dragPos[n.id] ?? effectiveOverrides[n.id] ?? positions[n.id]!;
    return { x: p.x, y: p.y, w: NODE_W, h: estimateNodeHeight(n.title, detailRows.get(n.id), n) };
  }), [shown, positions, effectiveOverrides, dragPos, detailKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const rectById = useMemo(() => new Map(shown.nodes.map((n, i) => [n.id, rects[i]!])), [shown, rects]);
  const rectIndex = useMemo(() => makeRectIndex(rects), [rects]);
  const effRightEdge = useMemo(() => rects.reduce((m, r) => Math.max(m, r.x + r.w), rightEdge), [rects, rightEdge]);
  // Label anchors depend only on rect geometry: compute once per rect change,
  // not per render/edge-label evaluation.
  const labelAnchors = useMemo(() => {
    const anchors = new Map<object, { x: number; y: number }>();
    for (const e of shown.edges) {
      if (loopIndices.has(e)) continue;
      const fromRect = rectById.get(e.from), toRect = rectById.get(e.to);
      if (!fromRect || !toRect) continue;
      anchors.set(e, edgeLabelAnchor(fromRect.x + NODE_W / 2, fromRect.y + fromRect.h, toRect.x + NODE_W / 2, toRect.y, rectIndex));
    }
    return anchors;
  }, [shown, loopIndices, rectById, rectIndex]);
  const centerOn = useCallback((id: string) => {
    const r = rectById.get(id);
    const inst = rfRef.current;
    if (!r || !inst) return;
    void inst.setCenter(r.x + r.w / 2, r.y + r.h / 2, { zoom: Math.max(inst.getZoom(), 0.8), duration: camDuration });
  }, [rectById, camDuration]);
  const cycleFind = useCallback((direction: number) => {
    if (!matches.length) return;
    const next = nextFindIndex(findIndex, matches.length, direction);
    setFindIndex(next);
    centerOn(matches[next]!);
  }, [matches, findIndex, centerOn]);
  const closeFind = useCallback(() => {
    setFindOpen(false);
    setFindQuery("");
    setFindIndex(-1);
    canvasRef.current?.focus({ preventScroll: true });
  }, []);
  // Faint background bands: one per non-main lane, one per fork group.
  const bandGroups = useMemo<BandGroup[]>(() => {
    const groups: BandGroup[] = [];
    const forkWorkspaces = new Set<string>();
    for (const g of workspaces?.groups ?? []) for (const b of g.branches) forkWorkspaces.add(b.workspace);
    const byWorkspace = new Map<string, string[]>();
    for (const n of shown.nodes) {
      const ws = workspaces?.workspaceOf[n.id] ?? "main";
      if (ws === "main" || forkWorkspaces.has(ws)) continue;
      byWorkspace.set(ws, [...(byWorkspace.get(ws) ?? []), n.id]);
    }
    for (const [ws, ids] of byWorkspace) groups.push({ key: `lane:${ws}`, label: ws.split("/").at(-1) ?? ws, nodeIds: ids });
    for (const g of workspaces?.groups ?? []) {
      const source = shown.nodes.find((n) => n.id === g.source);
      groups.push({ key: `fork:${g.source}`, label: `fork: ${source?.title ?? g.source}`, nodeIds: g.branches.flatMap((b) => b.nodes) });
    }
    return groups;
  }, [shown, workspaces]);
  const bands = useMemo(() => computeBands(bandGroups, rectById), [bandGroups, rectById]);
  const minimapShown = minimapPref === "on" || (minimapPref === "auto" && shown.nodes.length > 6);
  const fitPadding = canvasFitPadding(narrow, loops.length, minimapShown);
  // Seam: RF 13 Controls has no aria-hidden passthrough (buttons carry their own
  // aria-labels; the inner SVGs are decorative) and MiniMap types aria-* props it
  // never spreads onto its svg. Hide the mounted decorative SVGs imperatively;
  // nodes persist across RF re-renders, so one pass per minimap mount suffices.
  useEffect(() => {
    const root = canvasRef.current;
    if (!root) return;
    root.querySelectorAll(".react-flow__controls svg").forEach((s) => s.setAttribute("aria-hidden", "true"));
    root.querySelectorAll(".react-flow__minimap-svg").forEach((s) => s.setAttribute("aria-hidden", "true"));
  }, [minimapShown]);
  // Refit (duration 0) when the layout around the canvas changes shape: a sidebar
  // toggle, or the container crossing the 1100/640 breakpoints. Ordinary resizes
  // within a band leave the user's camera alone. fitPadding is read via a ref so
  // neither effect re-runs on every render's fresh padding object.
  const fitPaddingRef = useRef(fitPadding);
  fitPaddingRef.current = fitPadding;
  if (sharedFitPaddingRef) sharedFitPaddingRef.current = fitPadding;
  const refit = useCallback(() => {
    rfRef.current?.fitView({ padding: fitPaddingRef.current, maxZoom: 1, duration: 0 });
  }, []);
  const prevCollapsedRef = useRef(sidebarCollapsed);
  useEffect(() => {
    const prev = prevCollapsedRef.current;
    prevCollapsedRef.current = sidebarCollapsed;
    if (prev === undefined || sidebarCollapsed === undefined || prev === sidebarCollapsed) return;
    // Wait out the sidebar width transition (--dur-panel) so fitView sees the final pane size.
    const t = window.setTimeout(refit, 200);
    return () => window.clearTimeout(t);
  }, [sidebarCollapsed, refit]);
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const bucket = (w: number) => w <= 640 ? 0 : w <= 1100 ? 1 : 2;
    let prev = bucket(el.clientWidth);
    let timer: number | undefined;
    const ro = new ResizeObserver(() => {
      const next = bucket(el.clientWidth);
      if (next === prev) return;
      prev = next;
      window.clearTimeout(timer);
      timer = window.setTimeout(refit, 150);
    });
    ro.observe(el);
    return () => { ro.disconnect(); window.clearTimeout(timer); };
  }, [refit]);
  // Fork group: only the first fork edge from each source (shown order) may carry the shared label.
  const firstForkEdge = new Map<string, (typeof shown.edges)[number]>();
  for (const e of shown.edges) if (e.fork === true && !firstForkEdge.has(e.from)) firstForkEdge.set(e.from, e);
  const edges: Edge<EdgeData>[] = shown.edges.map((e) => {
    const loopIndex = loopIndices.get(e);
    const isSel = refSet.has(e.from) || refSet.has(e.to) || (selId !== null && (e.from === selId || e.to === selId));
    // Route/loop labels always show; plain/fork file labels only when revealed.
    const revealed = isSel || e.from === hoverId || e.to === hoverId || zoomBig;
    const showLabel = !showEdgeLabels ? false
      : loopIndex !== undefined || e.route !== undefined ? true
      : !revealed ? false
      : e.fork === true ? firstForkEdge.get(e.from) === e : true;
    const fromRect = rectById.get(e.from), toRect = rectById.get(e.to);
    const anchor = labelAnchors.get(e) ?? null;
    return {
      id: `${e.from}->${e.to}${e.on === "failure" ? ":failure" : ""}`, source: e.from, target: e.to, type: "g",
      data: { label: e.label ?? "", showLabel, dashed: !inDiff && status(e.from) !== "done", hot: isSel,
        fork: e.fork === true, failure: e.on === "failure", shape: edgeShape(e, shown, loopIndex !== undefined),
        loopX: loopIndex === undefined ? undefined : loopChannelX(effRightEdge, loopIndex),
        loopFromX: loopIndex === undefined || !fromRect ? undefined : fromRect.x + NODE_W,
        loopFromY: loopIndex === undefined || !fromRect ? undefined : fromRect.y + fromRect.h / 2,
        loopToX: loopIndex === undefined || !toRect ? undefined : toRect.x + NODE_W,
        loopToY: loopIndex === undefined || !toRect ? undefined : toRect.y + toRect.h / 2,
        labelX: anchor?.x, labelY: anchor?.y,
        loopLabel: loopIndex === undefined ? undefined : inDiff ? `↶ ${e.route}` : loopPassLabel(e, live?.nodes[e.from]),
        diffStatus: inDiff ? edgeDiffStatus(`${e.from}→${e.to}`, changes!.edges) : undefined,
        route: e.route,
        routeState: e.route === undefined ? undefined : routeEdgeState(e.route, inDiff ? "waiting" : status(e.from), inDiff ? undefined : live?.nodes[e.from]?.route) },
    };
  });

  return (
    <div id="canvas" ref={canvasRef} tabIndex={-1}
      onKeyDown={(e) => {
        // Canvas find stays inside the canvas: elsewhere the browser's own find wins.
        if ((e.metaKey || e.ctrlKey) && !e.altKey && (e.key === "f" || e.key === "F")) {
          e.preventDefault();
          setFindOpen(true);
          requestAnimationFrame(() => findInputRef.current?.focus());
          return;
        }
        if (e.key === "Escape" && findOpen) { e.preventDefault(); closeFind(); return; }
        // Canvas zoom keys (only when focus is inside the canvas and not typing).
        if (e.metaKey || e.ctrlKey || e.altKey) return;
        const t = e.target as HTMLElement;
        if (t.closest("input, textarea, select, [contenteditable]")) return;
        const inst = rfRef.current;
        if (!inst) return;
        if (e.key === "+" || e.key === "=") { e.preventDefault(); void inst.zoomIn({ duration: camDuration }); }
        else if (e.key === "-" || e.key === "_") { e.preventDefault(); void inst.zoomOut({ duration: camDuration }); }
        else if (e.key === "f" || e.key === "F" || e.key === "0") { e.preventDefault(); void inst.fitView({ padding: fitPadding, maxZoom: 1, duration: camDuration }); }
      }}
      onDoubleClick={(e) => {
        // Double-tap on empty pane = Fit View; on a node it stays a plain select (onNodeClick).
        const t = e.target as HTMLElement;
        if (t.closest(".react-flow__node, .react-flow__controls, .react-flow__minimap, button, a, input, textarea, select")) return;
        if (!t.closest(".react-flow__pane")) return;
        rfRef.current?.fitView({ padding: fitPadding, maxZoom: 1, duration: camDuration });
      }}>
      {legacy && <div className="legacy-banner" role="note" title={legacy}>Legacy graph: display only</div>}
      {findOpen && (
        <div className={`canvas-find${diff && onModeChange ? " below-diff-bar" : ""}`} role="search">
          <input ref={findInputRef} value={findQuery} aria-label="Find node"
            placeholder="Find node: id, title, kind or status"
            onChange={(e) => { setFindQuery(e.target.value); setFindIndex(-1); }}
            onKeyDown={(e) => {
              if (e.key === "Escape") { e.stopPropagation(); closeFind(); }
              else if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); cycleFind(e.shiftKey ? -1 : 1); }
            }} />
          <span className="canvas-find-count" aria-live="polite">
            {matches.length ? `${activeIndex + 1}/${matches.length}` : "0/0"}
          </span>
          <button type="button" className="sm" aria-label="Close find" onClick={closeFind}>×</button>
        </div>
      )}
      {diff && onModeChange && (
        <div className="diff-bar">
          <div className="segmented" role="group" aria-label="Graph view">
            <button type="button" className={mode === "current" ? "active" : ""} aria-pressed={mode === "current"}
              onClick={() => onModeChange("current")}>Current</button>
            <button type="button" className={mode === "proposed" ? "active" : ""} aria-pressed={mode === "proposed"}
              onClick={() => onModeChange("proposed")}>Proposed changes</button>
          </div>
          {/* counts live on the proposal card only (one counts surface) */}
        </div>
      )}
      {dragEnabled && hasOverrides && (
        <button type="button" className="sm reset-layout"
          onClick={() => { setOverrides({}); try { localStorage.removeItem(storageKey); } catch { /* storage unavailable */ } }}>
          Reset layout
        </button>
      )}
      <ReactFlow key={shown.name} nodes={nodes} onNodesChange={onNodesChange} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        onInit={(inst) => {
          rfRef.current = inst;
          // Fit after mount so the pane's real size is known (the fitView prop can run before layout on phones).
          if (shown.nodes.length) inst.fitView({ padding: fitPadding, maxZoom: 1, duration: camDuration });
        }} minZoom={0.1}
        nodesDraggable={dragEnabled} nodesConnectable={false} elementsSelectable={!!onSetRefs} edgesFocusable={false}
        selectionKeyCode={onSetRefs ? "Shift" : null} selectionOnDrag={!!onSetRefs} deleteKeyCode={null}
        onSelectionChange={onSelectionChange} onSelectionStart={onSelectionStart} onSelectionEnd={onSelectionEnd}
        proOptions={{ hideAttribution: true }}
        onMove={onViewportMove}
        onNodeClick={(e, n) => (e.shiftKey || e.metaKey || e.ctrlKey) && !inDiff ? onToggleRef?.(n.id) : onSelect({ type: "node", id: n.id })}
        onNodeMouseEnter={(_e, n) => setHoverId(n.id)}
        onNodeMouseLeave={(_e, n) => setHoverId((cur) => cur === n.id ? null : cur)}
        onPaneClick={() => { onSelect({ type: "architect" }); canvasRef.current?.focus({ preventScroll: true }); }}>
        <ViewportPortal>
          {bands.map((b) => (
            <div key={b.key} className="canvas-band" aria-hidden="true"
              style={{ transform: `translate(${b.x}px, ${b.y}px)`, width: b.w, height: b.h }}>
              <span className="canvas-band-label">{b.label}</span>
            </div>
          ))}
        </ViewportPortal>
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--dot)" />
        <Controls showInteractive={false} position="bottom-right" fitViewOptions={{ padding: fitPadding, maxZoom: 1, duration: camDuration }} />
        {minimapShown && <MiniMap position="bottom-right" pannable zoomable />}
      </ReactFlow>
    </div>
  );
}
