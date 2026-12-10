import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import "./canvas.css";
import {
  Background, BackgroundVariant, BaseEdge, Controls, EdgeLabelRenderer, Handle, MiniMap, Position, ReactFlow, getBezierPath, getSmoothStepPath,
  type EdgeProps, type NodeChangeset, type NodeProps, type Edge, type Node,
} from "@xyflow/react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { GraphPrInfo, LiveInboxItem, LiveNode } from "../shared/runstate.ts";
import { backEdges } from "../shared/validate.ts";
import type { GraphDiff } from "../shared/graphdiff.ts";
import { NODE_W, estimateNodeHeight, layoutGraph } from "./layout.ts";
import { edgeShape, edgeShapeStyle, loopEdgePath, nodeShape, shapePath, type EdgeShape, type NodeShape } from "./shapes.ts";
import { ST, displayStatus, heldByArchitect, isHeldStatus, statusShort, type DisplayStatus, type RunNodeStatus } from "./status.ts";
import { attemptLabel, branchTint, conditionChoice, edgeStroke, loopPassLabel, kindCardDetail, kindGlyph, kindLabel, routeEdgeState, routeEdgeStyle, safeWorkspaces, usageTitle, type LiveConditionFields } from "./kinds.ts";
import { diffBackEdges, diffLegend, edgeDiffStatus, mergeForDiff, nodeDecoration, type DiffStatus } from "./proposalDiff.ts";
import { effectiveIsolation } from "./container.ts";

type Statuses = Record<string, RunNodeStatus>;
interface NodeData extends Record<string, unknown> {
  title: string; status: DisplayStatus; selected: boolean; glyph: string; detail: string;
  choice: string; kind: string; shape: NodeShape; attempt: string | null; tint: string;
  /** "main" or the branch workspace id, shown on branch cards. */
  workspace: string;
  /** Set only in diff mode. */
  diffStatus?: DiffStatus; diffTag?: string; diffDetail?: string;
  /** Isolation badge shown on host-isolation nodes. */
  isolation?: "container" | "host";
  /** Short PR state indicator, from the node's live PR record. */
  prState?: string;
  /** The Architect is handling this node's raise: the card reads "held · Architect". */
  byArchitect?: boolean;
  /** Token-budget state from the live run; a badge shows only on warn/stop. */
  budget?: "warn" | "stop";
  usageTitle?: string;
}
interface EdgeData extends Record<string, unknown> {
  label: string; dashed: boolean; hot: boolean; fork: boolean; shape: EdgeShape; diffStatus?: DiffStatus;
  /** Route name on an edge leaving a condition. */
  route?: string;
  loopX?: number;
  loopRowBottom?: number;
  loopLabel?: string;
  /** Visual state of a route edge after the condition chose a route. */
  routeState?: "chosen" | "not-chosen" | "pending";
}

/** SVG viewbox height for shaped outlines; preserveAspectRatio=none maps it to the real card height. */
const SHAPE_VIEW_H = 100;

function GNode({ data }: NodeProps<Node<NodeData>>) {
  const st = ST[data.status]!;
  const diff = data.diffStatus;
  const shaped = data.shape !== "rounded";
  return (
    <div className={"node kind-" + data.shape + " " + data.status + (data.selected ? " sel" : "") + (data.tint ? " tinted" : "") + (diff ? " diff-" + diff : "")}
      style={data.tint ? { "--branch": data.tint } as React.CSSProperties : undefined}>
      {shaped && (
        <svg className="shape" viewBox={`0 0 ${NODE_W} ${SHAPE_VIEW_H}`} preserveAspectRatio="none" aria-hidden="true">
          <path className="ring" d={shapePath(data.shape, NODE_W, SHAPE_VIEW_H)} />
          <path className="outline" d={shapePath(data.shape, NODE_W, SHAPE_VIEW_H)} />
        </svg>
      )}
      <Handle type="target" position={Position.Top} />
      {data.diffTag && <span className={"difftag " + diff}>{data.diffTag}</span>}
      {data.isolation === "host" && <span className="iso-tag" title="Runs on the host, without a container">Host</span>}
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
        <span className="tt">{data.title}</span>
      </div>
      {data.detail && <div className="detail mono" title={data.detail}>{data.detail}</div>}
      {data.choice && <div className="detail mono route-choice" title={data.choice}>{data.choice}</div>}
      {data.diffDetail && <div className="detail mono diff-fields" title={data.diffDetail}>{data.diffDetail}</div>}
      {data.workspace !== "main" && <div className="detail mono ws" title={`workspace ${data.workspace}`}>{data.workspace}</div>}
      <div className="s">
        {data.kind !== "Agent" && <span className="kindname">{data.kind}</span>}
        {data.attempt && <span className="attempt">{data.attempt}</span>}
        <span title={data.byArchitect ? "Held while the Architect handles it" : undefined}>{diff ? (diff === "unchanged" ? "unchanged" : diff) : statusShort(data.status, !!data.byArchitect)}</span>
        {data.prState && <span className={"pr-tag pr-" + data.prState} title={`Pull request: ${data.prState}`}>PR {data.prState}</span>}
        {data.budget && <span className="pr-tag" style={{ color: data.budget === "warn" ? "var(--attention)" : "var(--failed)" }} title={data.usageTitle}>{data.budget === "warn" ? "token budget" : "token stop"}</span>}
      </div>
      <Handle type="source" position={Position.Bottom} />
    </div>
  );
}

/** Inline SVG caps, so every cap uses exactly the same color as its line in all states. */
function EdgeCaps({ shape, stroke, sourceX, sourceY, targetX, targetY, path }: {
  shape: EdgeShape; stroke: string; sourceX: number; sourceY: number; targetX: number; targetY: number; path: string;
}) {
  const caps = edgeShapeStyle(shape);
  // Direction at each end derived from a tiny sample of the actual path: the path
  // string starts at the source and ends at the target, so use the adjacent geometry.
  const endAngle = (() => {
    const numbers = path.replace(/[^0-9.eE-]/g, " ").trim().split(/\s+/).filter(Boolean).map(Number);
    const n = numbers.length;
    if (n < 4) return Math.atan2(targetY - sourceY, targetX - sourceX) * 180 / Math.PI;
    const dx = numbers[n - 2]! - numbers[n - 4]!;
    const dy = numbers[n - 1]! - numbers[n - 3]!;
    return Math.atan2(dy, dx) * 180 / Math.PI;
  })();
  const angle = Number.isFinite(endAngle) ? endAngle : Math.atan2(targetY - sourceY, targetX - sourceX) * 180 / Math.PI;
  const startAngle = Math.atan2(targetY - sourceY, targetX - sourceX) * 180 / Math.PI;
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
  const [path, lx, ly] = d.loopX !== undefined ? loopEdgePath(sourceX, sourceY, targetX, targetY, d.loopX, d.loopRowBottom)
    : caps.path === "smooth-step"
    ? getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 12 })
    : getBezierPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition });
  const style = d.route === undefined
    ? edgeStroke(d.fork, d.hot)
    : routeEdgeStyle(d.routeState ?? "pending", d.hot, d.fork);
  const routeDim = d.routeState === "not-chosen";
  const plainLabel = !d.hot && !d.fork && d.route === undefined && d.shape !== "loop" && !(d.diffStatus && d.diffStatus !== "unchanged");
  const diffColors: Record<DiffStatus, string> = {
    added: "var(--add)", removed: "var(--del)", changed: "var(--attention)", unchanged: "var(--edge)",
  };
  const stroke = d.diffStatus && d.diffStatus !== "unchanged" ? diffColors[d.diffStatus] : d.shape === "loop" ? "var(--accent)" : style.stroke;
  const opacity = d.diffStatus === "unchanged" ? 0.45 : "opacity" in style ? style.opacity : 1;
  return (
    <>
      <BaseEdge path={path}
        className={d.fork ? "fork" : undefined}
        style={{ stroke, strokeWidth: (d.diffStatus && d.diffStatus !== "unchanged") || d.shape === "loop" ? 1.8 : style.width,
          strokeDasharray: (d.dashed || d.diffStatus === "removed") ? "4 4" : undefined, opacity }} />
      <g opacity={opacity}>
        <EdgeCaps shape={d.shape} stroke={stroke} sourceX={sourceX} sourceY={sourceY} targetX={targetX} targetY={targetY} path={path} />
      </g>
      {(d.loopLabel || d.route !== undefined || d.label) && (
        <EdgeLabelRenderer>
          <div className={"elabel" + (plainLabel ? " plain" : "") + (d.hot ? " hot" : "") + (d.fork && !d.hot ? " fork" : "")
            + (d.route !== undefined ? " route" : "") + (d.routeState === "chosen" ? " chosen" : "") + (routeDim ? " dim" : "")
            + (d.shape === "loop" ? " loop" : "")
            + (d.diffStatus ? " diff-" + d.diffStatus : "")}
            style={{ transform: `translate(-50%,-50%) translate(${lx}px,${ly}px)` }}
            title={d.loopLabel ?? (d.route !== undefined ? `route: ${d.route}` : undefined)}>
            {d.loopLabel ?? d.route ?? d.label}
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
export function Canvas({ graph, statuses, selection, onSelect, referencedIds = [], onToggleRef, onSetRefs, graphKey, live, attention, legacy, diff, mode = "current", onModeChange }: {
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
  const detailRows = new Map(shown.nodes.map((n) => [n.id,
    Number(!!kindCardDetail(n)) + Number((workspaces?.workspaceOf[n.id] ?? "main") !== "main")
    + Number(inDiff ? !!decorations.get(n.id)?.detail : n.kind === "condition" && !!live?.nodes[n.id]?.route),
  ]));
  const detailKey = JSON.stringify([...detailRows]);
  const positions = useMemo(() => layoutGraph(shown, detailRows, shown.edges.filter((e) => !loopIndices.has(e))),
    [shown, detailKey, loopIndices]);
  const rightEdge = Math.max(0, ...Object.values(positions).map(({ x }) => x + NODE_W));
  const selId = selection.type === "node" ? selection.id : null;
  const refSet = new Set(referencedIds);
  const status = (id: string): RunNodeStatus => statuses[id] ?? "waiting";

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
  const effectiveOverrides: Record<string, XY> = {};
  if (!inDiff) {
    for (const [id, p] of Object.entries(overrides)) if (shownIds.has(id)) effectiveOverrides[id] = p;
  }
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

  // React Flow 13 drops the handle bounds when a controlled node is replaced without its
  // measurements. Carry them forward so status and selection updates don't erase edges.
  const [measurements, setMeasurements] = useState<Record<string, NonNullable<Node["measured"]>>>({});
  // Live node-drag preview: positions from dragging:true changes, rAF-throttled into state
  // (controlled nodes are rebuilt from props each render, which would fight RF's internal drag).
  const [dragPos, setDragPos] = useState<Record<string, XY>>({});
  const pendingDrag = useRef<Record<string, XY>>({});
  const dragRaf = useRef<number | null>(null);
  useEffect(() => () => { if (dragRaf.current !== null) cancelAnimationFrame(dragRaf.current); }, []);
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
  const architectHeld = heldByArchitect(live?.inbox);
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
        glyph: kindGlyph(n), detail: kindCardDetail(n), choice: choiceText,
        kind: kindLabel(n), shape: nodeShape(n), attempt: inDiff ? null : attemptLabel(live?.nodes[n.id] ?? null),
        tint: inDiff ? "" : branchTint(workspace, workspaces), workspace,
        diffStatus: deco?.status, diffTag: deco?.tag, diffDetail: deco?.detail,
        isolation: inDiff ? undefined : effectiveIsolation(n) === "host" ? "host" : undefined,
        prState: !inDiff && n.kind === "milestone" ? live?.graphPr?.state : undefined,
        byArchitect: !inDiff && architectHeld.has(n.id),
        budget: inDiff ? undefined : live?.nodes[n.id]?.budget,
        usageTitle: inDiff ? undefined : usageTitle(live?.nodes[n.id]?.usage) || undefined,
      },
      initialWidth: NODE_W, initialHeight: estimateNodeHeight(n.title, detailRows.get(n.id), n),
      measured: measurements[n.id], draggable: dragEnabled, connectable: false,
    };
  });
  const rowBottoms = new Map<number, number>();
  for (const n of nodes) {
    const { y } = n.position;
    rowBottoms.set(y, Math.max(rowBottoms.get(y) ?? y, y + n.initialHeight!));
  }
  const edges: Edge<EdgeData>[] = shown.edges.map((e) => {
    const loopIndex = loopIndices.get(e);
    const isSel = refSet.has(e.from) || refSet.has(e.to) || (selId !== null && (e.from === selId || e.to === selId));
    return {
      id: `${e.from}->${e.to}`, source: e.from, target: e.to, type: "g",
      data: { label: e.label ?? "", dashed: !inDiff && status(e.from) !== "done", hot: isSel,
        fork: e.fork === true, shape: edgeShape(e, shown, loopIndex !== undefined),
        loopX: loopIndex === undefined ? undefined : rightEdge + 52 + loopIndex * 44,
        loopRowBottom: loopIndex === undefined ? undefined : rowBottoms.get(positions[e.from]!.y),
        loopLabel: loopIndex === undefined ? undefined : inDiff ? `↶ ${e.route}` : loopPassLabel(e, live?.nodes[e.from]),
        diffStatus: inDiff ? edgeDiffStatus(`${e.from}→${e.to}`, changes!.edges) : undefined,
        route: e.route,
        routeState: e.route === undefined ? undefined : routeEdgeState(e.route, inDiff ? "waiting" : status(e.from), inDiff ? undefined : live?.nodes[e.from]?.route) },
    };
  });

  return (
    <div id="canvas">
      {legacy && <div className="legacy-banner" role="note" title={legacy}>Legacy graph: display only</div>}
      {diff && onModeChange && (
        <div className="diff-bar">
          <div className="segmented" role="group" aria-label="Graph view">
            <button type="button" className={mode === "current" ? "active" : ""} aria-pressed={mode === "current"}
              onClick={() => onModeChange("current")}>Current</button>
            <button type="button" className={mode === "proposed" ? "active" : ""} aria-pressed={mode === "proposed"}
              onClick={() => onModeChange("proposed")}>Proposed changes</button>
          </div>
          {inDiff && <span className="diff-legend" title="added · changed · removed">{diffLegend(diff.diff) || "no changes"}</span>}
        </div>
      )}
      {dragEnabled && hasOverrides && (
        <button type="button" className="sm reset-layout"
          onClick={() => { setOverrides({}); try { localStorage.removeItem(storageKey); } catch { /* storage unavailable */ } }}>
          Reset layout
        </button>
      )}
      <ReactFlow key={shown.name} nodes={nodes} onNodesChange={onNodesChange} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        fitView fitViewOptions={{ padding: loops.length ? { top: 32, bottom: 32, left: 30, right: "30%" } : 0.12, maxZoom: 1 }} minZoom={0.3}
        nodesDraggable={dragEnabled} nodesConnectable={false} elementsSelectable={!!onSetRefs}
        selectionKeyCode={onSetRefs ? "Shift" : null} selectionOnDrag={!!onSetRefs} deleteKeyCode={null}
        onSelectionChange={onSelectionChange} onSelectionStart={onSelectionStart} onSelectionEnd={onSelectionEnd}
        proOptions={{ hideAttribution: true }}
        onNodeClick={(e, n) => (e.shiftKey || e.metaKey || e.ctrlKey) && !inDiff ? onToggleRef?.(n.id) : onSelect({ type: "node", id: n.id })}
        onPaneClick={() => onSelect({ type: "architect" })}>
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="var(--dot)" />
        <Controls showInteractive={false} position="bottom-right" />
        {shown.nodes.length > 6 && <MiniMap position="bottom-right" pannable zoomable />}
      </ReactFlow>
    </div>
  );
}
