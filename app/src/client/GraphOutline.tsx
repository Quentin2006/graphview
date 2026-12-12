import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import "./outline.css";
import type { Graph, GraphNode } from "../shared/types.ts";
import { backEdges, nodeKind } from "../shared/validate.ts";
import { ST, displayStatus, type RunNodeStatus } from "./status.ts";
import { kindLabel } from "./kinds.ts";

/** One tree row: a node, and (for subgraphs) its child nodes nested below it. */
export interface OutlineNode {
  /** Qualified id ("sub--child" inside a subgraph): unique, and the key statuses are stored under. */
  key: string;
  nodeId: string;
  /** The top-level node this row belongs to: selecting any row selects (and opens) this one. */
  rootId: string;
  title: string;
  kind: string;
  status: string;
  statusLabel: string;
  /** Direct dependencies ("after:") in this graph, by title, loop edges excluded. */
  deps: string[];
  level: number;
  children: OutlineNode[];
  /** Screen-reader label for the row. */
  label: string;
}

type Statuses = Record<string, RunNodeStatus | undefined>;

/** Stable Kahn topological order over the forward DAG (loop edges excluded); leftovers keep declaration order. */
function topoNodes(graph: Graph): GraphNode[] {
  const loops = new Set(backEdges(graph));
  const ids = new Set(graph.nodes.map((n) => n.id));
  const indeg = new Map(graph.nodes.map((n) => [n.id, 0]));
  const succ = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  const seenEdge = new Set<string>();
  for (const e of graph.edges ?? []) {
    if (loops.has(e) || e.from === e.to || !ids.has(e.from) || !ids.has(e.to)) continue;
    const k = `${e.from}\0${e.to}`;
    if (seenEdge.has(k)) continue;
    seenEdge.add(k);
    succ.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  const queue = graph.nodes.filter((n) => !indeg.get(n.id)).map((n) => n.id);
  const byId = new Map(graph.nodes.map((n) => [n.id, n]));
  const out: GraphNode[] = [];
  const done = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]!;
    done.add(id);
    out.push(byId.get(id)!);
    for (const t of succ.get(id)!) {
      const d = indeg.get(t)! - 1;
      indeg.set(t, d);
      if (!d) queue.push(t);
    }
  }
  for (const n of graph.nodes) if (!done.has(n.id)) out.push(n); // cyclic/invalid graph: declaration order
  return out;
}

const MAX_DEPTH = 10;

function buildLevel(
  graph: Graph, prefix: string, rootIdOf: (n: GraphNode) => string, level: number,
  statuses: Statuses, attention: Record<string, boolean> | undefined,
): OutlineNode[] {
  const loops = new Set(backEdges(graph));
  const titleOf = new Map(graph.nodes.map((n) => [n.id, n.title?.trim() ? n.title : n.id]));
  const depsOf = new Map<string, string[]>(graph.nodes.map((n) => [n.id, []]));
  for (const e of graph.edges ?? []) {
    if (loops.has(e) || !titleOf.has(e.from) || !depsOf.has(e.to)) continue;
    const t = titleOf.get(e.from)!;
    const deps = depsOf.get(e.to)!;
    if (!deps.includes(t)) deps.push(t);
  }
  return topoNodes(graph).map((n) => {
    const key = prefix ? `${prefix}--${n.id}` : n.id;
    const status = displayStatus(statuses[key] ?? "waiting", attention?.[key]);
    const statusLabel = ST[status]?.label ?? status;
    const kind = kindLabel(n);
    const deps = depsOf.get(n.id) ?? [];
    const rootId = rootIdOf(n);
    const childGraph = nodeKind(n) === "subgraph" && n.subgraph && level <= MAX_DEPTH ? n.subgraph.graph : null;
    const children = childGraph
      ? buildLevel(childGraph, key, () => rootId, level + 1, statuses, attention)
      : [];
    const label = `${n.title} — ${kind}, ${statusLabel}${deps.length ? `, after ${deps.join(", ")}` : ", no dependencies"}`;
    return { key, nodeId: n.id, rootId, title: n.title, kind, status, statusLabel, deps, level, children, label };
  });
}

/**
 * The graph as a tree for the outline: nodes in topological order (loop edges
 * excluded), subgraph children nested under their subgraph node. Statuses are
 * keyed by qualified id, so subgraph children read their own run state.
 */
export function buildOutlineTree(
  graph: Graph,
  statuses: Statuses = {},
  attention?: Record<string, boolean>,
): OutlineNode[] {
  return buildLevel(graph, "", (n) => n.id, 1, statuses, attention);
}

/** Rows currently visible: children appear only under an expanded parent. */
export function flattenOutline(tree: readonly OutlineNode[], expanded: ReadonlySet<string>): OutlineNode[] {
  const out: OutlineNode[] = [];
  const walk = (nodes: readonly OutlineNode[]) => {
    for (const n of nodes) {
      out.push(n);
      if (n.children.length && expanded.has(n.key)) walk(n.children);
    }
  };
  walk(tree);
  return out;
}

export interface OutlineKeyResult { focusKey?: string; expandKey?: string; collapseKey?: string }

/** APG tree keys over the visible rows: ↑↓ move, → expand / enter, ← collapse / leave, Home/End jump. */
export function outlineKey(
  tree: readonly OutlineNode[], expanded: ReadonlySet<string>, currentKey: string, key: string,
): OutlineKeyResult {
  const visible = flattenOutline(tree, expanded);
  const i = visible.findIndex((n) => n.key === currentKey);
  if (i < 0) return key === "Home" && visible[0] ? { focusKey: visible[0].key } : {};
  const cur = visible[i]!;
  switch (key) {
    case "ArrowDown": return visible[i + 1] ? { focusKey: visible[i + 1]!.key } : {};
    case "ArrowUp": return visible[i - 1] ? { focusKey: visible[i - 1]!.key } : {};
    case "Home": return visible[0] ? { focusKey: visible[0].key } : {};
    case "End": return visible[visible.length - 1] ? { focusKey: visible[visible.length - 1]!.key } : {};
    case "ArrowRight":
      if (cur.children.length && !expanded.has(cur.key)) return { expandKey: cur.key };
      return cur.children.length && expanded.has(cur.key) ? { focusKey: cur.children[0]!.key } : {};
    case "ArrowLeft": {
      if (cur.children.length && expanded.has(cur.key)) return { collapseKey: cur.key };
      // Leave to the parent row (the nearest visible row enclosing this one).
      for (let j = i - 1; j >= 0; j--) if (visible[j]!.level < cur.level) return { focusKey: visible[j]!.key };
      return {};
    }
    default: return {};
  }
}

function allExpanded(tree: readonly OutlineNode[]): Set<string> {
  const out = new Set<string>();
  const walk = (nodes: readonly OutlineNode[]) => {
    for (const n of nodes) if (n.children.length) { out.add(n.key); walk(n.children); }
  };
  walk(tree);
  return out;
}

/**
 * Keyboard-navigable text alternative to the canvas. Selecting a row calls
 * onSelect with the top-level node id, so the canvas selection and the node
 * panel follow exactly as a canvas click would drive them; a selection made
 * elsewhere (selectedId) is reflected on the matching row.
 */
export function GraphOutline({ graph, statuses = {}, attention, selectedId, onSelect }: {
  graph: Graph;
  /** Run status by qualified id (subgraph children included). */
  statuses?: Statuses;
  attention?: Record<string, boolean>;
  selectedId?: string | null;
  onSelect: (rootId: string) => void;
}) {
  const tree = useMemo(() => buildOutlineTree(graph, statuses, attention), [graph, statuses, attention]);
  const flat = useMemo(() => {
    const out: OutlineNode[] = [];
    const walk = (nodes: OutlineNode[]) => { for (const n of nodes) { out.push(n); walk(n.children); } };
    walk(tree);
    return out;
  }, [tree]);
  const byKey = useMemo(() => new Map(flat.map((n) => [n.key, n])), [flat]);
  const [expanded, setExpanded] = useState<Set<string>>(() => allExpanded(tree));
  const [focusedKey, setFocusedKey] = useState<string>(() =>
    (selectedId && byKey.get(selectedId) ? selectedId : flat[0]?.key) ?? "");
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef(false);

  // A graph edit that removes the focused row must not strand the roving tabindex.
  useEffect(() => {
    if (focusedKey && !byKey.has(focusedKey)) setFocusedKey(flat[0]?.key ?? "");
  }, [focusedKey, byKey, flat]);

  // Selection made elsewhere (canvas, sidebar, palette) moves the roving row to match —
  // but only when the selected key itself changes. A data refresh (the 5s status poll
  // rebuilds `byKey`) with the same selection must never steal the roving row from the
  // focused item. The key is only marked synced once its row exists, so a selection
  // that arrives before its row (graph reload) still syncs when the row appears.
  const syncedSelected = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!selectedId) { syncedSelected.current = null; return; }
    if (selectedId === syncedSelected.current) return;
    if (!byKey.has(selectedId)) return;
    syncedSelected.current = selectedId;
    setFocusedKey((prev) => {
      const cur = byKey.get(prev);
      return cur && cur.rootId !== selectedId ? selectedId : prev;
    });
  }, [selectedId, byKey]);

  // Visible focus follows keyboard navigation (never on mount or external selection).
  useEffect(() => {
    if (!pendingFocus.current) return;
    pendingFocus.current = false;
    const root = rootRef.current;
    if (!root) return;
    for (const el of root.querySelectorAll<HTMLElement>("[data-outline-key]"))
      if (el.dataset.outlineKey === focusedKey) { el.focus({ preventScroll: false }); return; }
  }, [focusedKey, expanded]);

  // Live region: announce per-node status changes (baseline render stays silent).
  const prevLabels = useRef<Map<string, string> | null>(null);
  const [liveMsg, setLiveMsg] = useState("");
  useEffect(() => {
    const labels = new Map(flat.map((n) => [n.key, `${n.title}: ${n.statusLabel}`]));
    const prev = prevLabels.current;
    prevLabels.current = labels;
    if (!prev) return;
    const changed = [...labels].filter(([k, v]) => prev.get(k) !== v).map(([, v]) => v);
    if (changed.length) setLiveMsg(changed.join("; "));
  }, [flat]);

  const onKeyDown = (e: KeyboardEvent<HTMLUListElement>) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>("[data-outline-key]");
    const cur = row ? byKey.get(row.dataset.outlineKey ?? "") : undefined;
    if (!cur) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      onSelect(cur.rootId);
      return;
    }
    const r = outlineKey(tree, expanded, cur.key, e.key);
    if (!r.focusKey && !r.expandKey && !r.collapseKey) return;
    e.preventDefault();
    if (r.expandKey) setExpanded((prev) => new Set(prev).add(r.expandKey!));
    if (r.collapseKey) setExpanded((prev) => { const next = new Set(prev); next.delete(r.collapseKey!); return next; });
    if (r.focusKey) { pendingFocus.current = true; setFocusedKey(r.focusKey); }
  };

  const renderNode = (n: OutlineNode): React.ReactNode => (
    <li key={n.key} role="treeitem" data-outline-key={n.key}
      tabIndex={n.key === focusedKey ? 0 : -1}
      aria-level={n.level}
      aria-selected={n.key === selectedId}
      aria-expanded={n.children.length ? expanded.has(n.key) : undefined}
      aria-label={n.label}
      className={"go-item" + (n.key === selectedId ? " go-sel" : "")}
      onFocus={(e) => { if (e.target === e.currentTarget) setFocusedKey(n.key); }}
      onClick={(e) => { e.stopPropagation(); e.currentTarget.focus({ preventScroll: true }); onSelect(n.rootId); }}>
      <span className="go-row" style={{ paddingLeft: `${n.level * 18}px` }}>
        <i className={"dot " + n.status} aria-hidden="true" style={{ background: ST[n.status]?.color }} />
        <span className="go-title">{n.title}</span>
        <span className="go-meta">
          {n.kind} · {n.statusLabel}{n.deps.length ? ` · after: ${n.deps.join(", ")}` : ""}
        </span>
      </span>
      {n.children.length > 0 && expanded.has(n.key) && (
        <ul role="group">{n.children.map(renderNode)}</ul>
      )}
    </li>
  );

  return (
    <div className="graph-outline" ref={rootRef} id="graph-outline">
      <div className="go-head">
        <h2>Graph outline</h2>
        <p>Arrow keys move · Left/Right expand or collapse · Enter opens the node · ⌘O returns to the canvas</p>
      </div>
      {flat.length === 0
        ? <p className="go-empty">This graph has no nodes.</p>
        : <ul role="tree" aria-label="Graph outline" className="go-tree" onKeyDown={onKeyDown}>{tree.map(renderNode)}</ul>}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">{liveMsg}</div>
    </div>
  );
}
