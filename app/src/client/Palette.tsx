import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { graphTitle } from "../shared/graphTitle.ts";
import type { GraphNode } from "../shared/types.ts";
import { foldSearchText, graphRank, graphStatusKind } from "./sidebarOrder.ts";
import { ST } from "./status.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";

/** A command the palette can run on Enter; App builds these from its existing handlers.
 *  `run` may revalidate asynchronously first: resolving to a string keeps the palette
 *  open and shows it inline (e.g. "That graph no longer exists"); void closes it. */
export interface PaletteAction {
  id: string;
  label: string;
  /** Displayed purpose text (for Settings deep links this is the purpose, not search keywords). */
  hint?: string;
  /** Search-only keywords (Settings deep links); never rendered as the meta text. */
  keywords?: string;
  group?: "settings" | "actions";
  /** Plain-search only (and only with a query): hidden from the `>` actions list and the empty list. */
  plainOnly?: boolean;
  run: () => void | string | Promise<void | string>;
}

/** Parse a palette query: trim first, then `>` = actions mode, `>>` escapes to a literal ">" search. */
export function parsePaletteQuery(q: string): { actionMode: boolean; needle: string } {
  const t = q.trim();
  if (t.startsWith(">>")) return { actionMode: false, needle: t.slice(1).trim().toLowerCase() };
  if (t.startsWith(">")) return { actionMode: true, needle: t.slice(1).trim().toLowerCase() };
  return { actionMode: false, needle: t.toLowerCase() };
}

/** The text shown in the input in `>` mode: the raw query minus the leading `>` (chip replaces it). */
export function stripPaletteActionPrefix(q: string): string {
  const t = q.trimStart();
  if (!t.startsWith(">") || t.startsWith(">>")) return q;
  return t.slice(1).replace(/^\s+/, "");
}

/** Next active palette index for a navigation key; null when the key/count does not navigate. Tab cycles like the arrows (focus stays in the input). */
export function paletteNextIndex(key: string, current: number, count: number, shiftKey = false): number | null {
  if (count <= 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key === "ArrowDown" || (key === "Tab" && !shiftKey)) return (current + 1) % count;
  if (key === "ArrowUp" || (key === "Tab" && shiftKey)) return (current - 1 + count) % count;
  return null;
}

export const PALETTE_CAPS = { graphs: 8, nodes: 5, actions: 3, settings: 3, actionMode: 12 } as const;

export function tokenizeQuery(query: string): string[] {
  return foldSearchText(query).trim().split(/\s+/).filter(Boolean);
}

interface TextMatch { bucket: number; titleMatch: boolean; goalMatch: boolean; keywordMatch: boolean }

function wordBoundaryIncludes(haystack: string, token: string): boolean {
  let i = haystack.indexOf(token);
  while (i >= 0) {
    if (i === 0 || !/[\p{L}\p{N}]/u.test(haystack[i - 1]!)) return true;
    i = haystack.indexOf(token, i + 1);
  }
  return false;
}

/**
 * Relevance buckets: 1 exact title, 2 title starts-with, 3 title word-boundary (all tokens),
 * 4 goal contains all tokens, 5 keywords contain all tokens, 6 substring anywhere
 * (all tokens across title+goal+keywords, or query-without-spaces inside title-without-spaces).
 */
function scoreText(title: string, goal: string, keywords: string, tokens: string[]): TextMatch | null {
  if (!tokens.length) return { bucket: 0, titleMatch: false, goalMatch: false, keywordMatch: false };
  const t = foldSearchText(title);
  const g = foldSearchText(goal);
  const k = foldSearchText(keywords);
  const phrase = tokens.join(" ");
  const noSpaceQ = tokens.join("");
  const noSpaceT = t.replace(/\s+/g, "");
  const noSpaceMatch = !!noSpaceQ && noSpaceT.includes(noSpaceQ);
  const m: Omit<TextMatch, "bucket"> = {
    titleMatch: tokens.some((x) => t.includes(x)) || noSpaceMatch,
    goalMatch: tokens.some((x) => g.includes(x)),
    keywordMatch: tokens.some((x) => k.includes(x)),
  };
  if (t.trim() === phrase) return { ...m, bucket: 1 };
  if (t.startsWith(phrase)) return { ...m, bucket: 2 };
  if (tokens.every((x) => wordBoundaryIncludes(t, x))) return { ...m, bucket: 3 };
  if (goal && tokens.every((x) => g.includes(x))) return { ...m, bucket: 4 };
  if (keywords && tokens.every((x) => k.includes(x))) return { ...m, bucket: 5 };
  const combined = `${t} ${g} ${k}`;
  if (tokens.every((x) => combined.includes(x)) || noSpaceMatch) return { ...m, bucket: 6 };
  return null;
}

/** Status dot-word for a graph row's meta (no project name). */
export function graphStatusMeta(graph: GraphSummary): string {
  switch (graphStatusKind(graph)) {
    case "attention": return "● needs you";
    case "failed": return "● failed";
    case "running": return "● running";
    case "done": return "○ done";
    case "draft": return "○ not run yet";
    default: return "○ waiting";
  }
}

/** "…<±30 chars around the first token hit>…" with whitespace collapsed. */
export function goalSnippet(goal: string, query: string | string[]): string {
  const tokens = (Array.isArray(query) ? query : tokenizeQuery(query)).map((x) => x.toLowerCase()).filter(Boolean);
  const lower = goal.toLowerCase();
  let idx = -1;
  let len = 0;
  for (const tok of tokens) {
    const i = lower.indexOf(tok);
    if (i >= 0 && (idx < 0 || i < idx)) { idx = i; len = tok.length; }
  }
  const flat = goal.replace(/\s+/g, " ").trim();
  if (idx < 0) return `…${flat.slice(0, 61)}…`;
  const compact = goal.slice(0, idx).replace(/\s+/g, " ").length;
  const start = Math.max(0, compact - 30);
  return `…${flat.slice(start, start + 60 + len).trim()}…`;
}

/** Title segments for <mark> highlighting: first case-insensitive hit per token, overlaps merged. */
export function highlightSegments(title: string, tokens: readonly string[]): Array<{ text: string; match: boolean }> {
  if (!tokens.length) return [{ text: title, match: false }];
  const lower = title.toLowerCase();
  const spans: Array<[number, number]> = [];
  for (const tok of tokens) {
    if (!tok) continue;
    const i = lower.indexOf(tok.toLowerCase());
    if (i >= 0) spans.push([i, i + tok.length]);
  }
  if (!spans.length) return [{ text: title, match: false }];
  spans.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of spans) {
    const last = merged[merged.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else merged.push([s, e]);
  }
  const out: Array<{ text: string; match: boolean }> = [];
  let pos = 0;
  for (const [s, e] of merged) {
    if (s > pos) out.push({ text: title.slice(pos, s), match: false });
    out.push({ text: title.slice(s, e), match: true });
    pos = e;
  }
  if (pos < title.length) out.push({ text: title.slice(pos), match: false });
  return out;
}

export interface RankedGraph {
  project: ProjectSummary; graph: GraphSummary; title: string; bucket: number;
  goalOnly: boolean; goalSnippet?: string; current: boolean;
}

/** Within a bucket: status tier (graphRank) > current graph > alpha. Empty query keeps tier order. */
export function rankGraphs(
  entries: ReadonlyArray<{ project: ProjectSummary; graph: GraphSummary }>,
  query: string,
  currentKey?: string | null,
): RankedGraph[] {
  const tokens = tokenizeQuery(query);
  const ranked: Array<RankedGraph & { i: number }> = [];
  entries.forEach(({ project, graph }, i) => {
    const title = graphTitle(graph.name, graph.title);
    const current = !!currentKey && `${project.id}/${graph.name}` === currentKey;
    if (!tokens.length) { ranked.push({ project, graph, title, bucket: 0, goalOnly: false, current, i }); return; }
    const m = scoreText(title, graph.goal ?? "", `${project.name} ${graph.name}`, tokens);
    if (!m) return;
    const goalOnly = !m.titleMatch && m.goalMatch;
    ranked.push({ project, graph, title, bucket: m.bucket, goalOnly, goalSnippet: goalOnly ? goalSnippet(graph.goal ?? "", tokens) : undefined, current, i });
  });
  ranked.sort((a, b) => a.bucket - b.bucket
    || graphRank(a.graph) - graphRank(b.graph)
    || Number(b.current) - Number(a.current)
    || a.title.localeCompare(b.title)
    || a.i - b.i);
  return ranked.map(({ i: _i, ...r }) => r);
}

export interface RankedNode { node: GraphNode; bucket: number }

/** Nodes by title rules, then alpha; empty query preserves graph order. */
export function rankNodes(nodes: readonly GraphNode[], query: string): RankedNode[] {
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return nodes.map((node) => ({ node, bucket: 0 }));
  const ranked: Array<RankedNode & { i: number }> = [];
  nodes.forEach((node, i) => {
    const m = scoreText(node.title, "", `${node.id} ${node.kind ?? "agent"}`, tokens);
    if (m) ranked.push({ node, bucket: m.bucket, i });
  });
  ranked.sort((a, b) => a.bucket - b.bucket || a.node.title.localeCompare(b.node.title) || a.i - b.i);
  return ranked.map(({ i: _i, node, bucket }) => ({ node, bucket }));
}

export function isSettingsAction(a: PaletteAction): boolean {
  return a.group === "settings" || !!a.plainOnly
    || (a.id !== "settings" && a.label.toLowerCase().startsWith("settings ·"));
}

export interface RankedAction { action: PaletteAction; bucket: number; titleMatch: boolean; keywordMatch: boolean; settings: boolean }

/** Actions by label rules (exact label first), stable within a bucket. */
export function rankActions(actions: readonly PaletteAction[], query: string): RankedAction[] {
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return actions.map((action) => ({ action, bucket: 0, titleMatch: false, keywordMatch: false, settings: isSettingsAction(action) }));
  const ranked: Array<RankedAction & { i: number }> = [];
  actions.forEach((action, i) => {
    const m = scoreText(action.label, "", `${action.hint ?? ""} ${action.keywords ?? ""} ${action.id}`, tokens);
    if (m) ranked.push({ action, bucket: m.bucket, titleMatch: m.titleMatch, keywordMatch: m.keywordMatch, settings: isSettingsAction(action), i });
  });
  ranked.sort((a, b) => a.bucket - b.bucket || a.i - b.i);
  return ranked.map(({ i: _i, ...r }) => r);
}

export interface PaletteDisplayItem {
  kind: "graph" | "node" | "action";
  key: string;
  title: string;
  meta: string;
  bucket: number;
  current: boolean;
  project?: ProjectSummary;
  graph?: GraphSummary;
  node?: GraphNode;
  action?: PaletteAction;
}

export interface PaletteSection {
  id: "graphs" | "nodes" | "actions" | "settings";
  label: string;
  items: PaletteDisplayItem[];
  total: number;
  overflow: number;
}

export interface PaletteBuildInput {
  projects: ProjectSummary[];
  graphsByProject: Record<string, GraphSummary[] | undefined>;
  nodes: readonly GraphNode[];
  actions: readonly PaletteAction[];
  /** Already-parsed needle (see parsePaletteQuery); tokenized/folded here. */
  query: string;
  actionMode: boolean;
  currentGraphKey?: string | null;
  currentGraphTitle?: string;
  nodeStatuses?: Record<string, string>;
}

function actionMeta(a: PaletteAction, settings: boolean): string {
  const raw = a.hint ?? "";
  if (!settings) return raw;
  // Settings deep-link meta is purpose text only — search keywords are never dumped here.
  return raw.length > 72 ? `${raw.slice(0, 71).trimEnd()}…` : raw;
}

function section(id: PaletteSection["id"], label: string, all: PaletteDisplayItem[], cap: number): PaletteSection | null {
  if (!all.length) return null;
  return { id, label, items: all.slice(0, cap), total: all.length, overflow: Math.max(0, all.length - cap) };
}

/**
 * Grouped, capped palette model. Plain mode: Graphs(8) / Nodes(5) / Actions(3) / Settings(3).
 * Settings deep links rank at bucket 5 on keyword-only matches, but the Settings group only
 * opens in plain mode when some entry title-matches — keyword-only entries can then fill the
 * cap behind the title matches. `>` mode: actions only, cap 12.
 */
export function buildPaletteSections(input: PaletteBuildInput): PaletteSection[] {
  const { projects, graphsByProject, nodes, actions, query, actionMode } = input;
  const tokens = tokenizeQuery(query);

  if (actionMode) {
    const ranked = rankActions(actions.filter((a) => !a.plainOnly), query);
    const all: PaletteDisplayItem[] = ranked.map((r) => ({
      kind: "action", key: `a:${r.action.id}`, title: r.action.label,
      meta: actionMeta(r.action, r.settings), bucket: r.bucket, current: false, action: r.action,
    }));
    const s = section("actions", "", all, PALETTE_CAPS.actionMode);
    return s ? [s] : [];
  }

  const entries = projects.flatMap((project) => (project.missing ? []
    : (graphsByProject[project.id] ?? []).map((graph) => ({ project, graph }))));
  const rankedGraphs = rankGraphs(entries, query, input.currentGraphKey);
  const multiProject = new Set(rankedGraphs.map((r) => r.project.id)).size > 1;
  const graphItems: PaletteDisplayItem[] = rankedGraphs.map((r) => {
    let meta = r.goalOnly && r.goalSnippet ? r.goalSnippet : graphStatusMeta(r.graph);
    if (!r.goalOnly && multiProject) meta = `${r.project.name} · ${meta}`;
    if (r.current) meta = `${meta} · current`;
    return {
      kind: "graph", key: `g:${r.project.id}/${r.graph.name}`, title: r.title, meta,
      bucket: r.bucket, current: r.current, project: r.project, graph: r.graph,
    };
  });

  const nodeItems: PaletteDisplayItem[] = rankNodes(nodes, query).map((r) => {
    const status = input.nodeStatuses?.[r.node.id];
    const word = status ? (ST[status]?.short ?? status) : (r.node.kind ?? "agent");
    const meta = input.currentGraphTitle ? `${input.currentGraphTitle} · ${word}` : word;
    return { kind: "node", key: `n:${r.node.id}`, title: r.node.title, meta, bucket: r.bucket, current: false, node: r.node };
  });

  const rankedActions = rankActions(actions, query);
  let actionItems: PaletteDisplayItem[];
  let settingsItems: PaletteDisplayItem[] = [];
  if (!tokens.length) {
    // Empty query: only New graph / Run graph (contextual label) / Settings, in that order.
    const byId = new Map(rankedActions.filter((r) => !r.settings).map((r) => [r.action.id, r]));
    actionItems = ["new-graph", "run-toggle", "settings"].flatMap((id) => {
      const r = byId.get(id);
      return r ? [{
        kind: "action" as const, key: `a:${r.action.id}`, title: r.action.label,
        meta: actionMeta(r.action, false), bucket: 0, current: false, action: r.action,
      }] : [];
    });
  } else {
    const toItem = (r: RankedAction): PaletteDisplayItem => ({
      kind: "action", key: `a:${r.action.id}`, title: r.action.label,
      meta: actionMeta(r.action, r.settings), bucket: r.bucket, current: false, action: r.action,
    });
    actionItems = rankedActions.filter((r) => !r.settings).map(toItem);
    const settings = rankedActions.filter((r) => r.settings);
    if (settings.some((r) => r.titleMatch)) settingsItems = settings.map(toItem);
  }

  return [
    section("graphs", "Graphs", graphItems, PALETTE_CAPS.graphs),
    section("nodes", `Nodes in ${input.currentGraphTitle || "current graph"}`, nodeItems, PALETTE_CAPS.nodes),
    section("actions", "Actions", actionItems, PALETTE_CAPS.actions),
    section("settings", "Settings", settingsItems, PALETTE_CAPS.settings),
  ].filter((s): s is PaletteSection => !!s);
}

export function Palette({ onClose, projects, graphsByProject, nodes, actions, onOpenGraph, onSelectNode, currentGraphKey, currentGraphTitle, nodeStatuses }: {
  onClose: () => void;
  projects: ProjectSummary[];
  graphsByProject: Record<string, GraphSummary[] | undefined>;
  /** Nodes of the currently open graph ([] when none / drafting). */
  nodes: GraphNode[];
  actions: PaletteAction[];
  /** Resolve to a string to keep the palette open with that inline error (stale item). */
  onOpenGraph: (projectId: string, graphName: string) => void | string | Promise<void | string>;
  onSelectNode: (nodeId: string) => void | string | Promise<void | string>;
  /** `${projectId}/${graphName}` of the open graph: preselected on empty query, tagged "current". */
  currentGraphKey?: string | null;
  currentGraphTitle?: string;
  nodeStatuses?: Record<string, string>;
}) {
  const [q, setQ] = useState("");
  const [activeOverride, setActive] = useState<number | null>(null);
  const [err, setErr] = useState("");
  const activatingRef = useRef(false);
  const composingRef = useRef(false);
  /** The activating key is still physically held (keydown seen, keyup not yet): see swallowHeldKey. */
  const keyHeldRef = useRef<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const downOnBackdrop = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const uid = useId().replace(/:/g, "");
  const listBoxId = `pal-${uid}-list`;

  const prevRef = useRef<HTMLElement | null>(null);
  const restoreFocus = useCallback(() => {
    const prev = prevRef.current;
    if (prev && prev !== document.body && document.contains(prev)) prev.focus({ preventScroll: true });
  }, []);

  const { actionMode, needle } = parsePaletteQuery(q);
  const actionModeRef = useRef(actionMode);
  actionModeRef.current = actionMode;
  /** First Esc in `>` mode exits to plain search (text kept); a second Esc closes (see effect below). */
  const exitActionMode = useCallback(() => {
    setQ((prev) => stripPaletteActionPrefix(prev));
    setActive(null);
    inputRef.current?.focus({ preventScroll: true });
  }, []);

  // Focus the input on open; on close give focus back to whatever had it — unless
  // activating an item moved focus somewhere deliberate (e.g. Settings), mirroring
  // the Sidebar confirm-focus pattern (restore only from body / inside the palette).
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    prevRef.current = prev;
    inputRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        if (actionModeRef.current) { exitActionMode(); return; }
        restoreFocus(); onCloseRef.current();
        return;
      }
      // Focus trap (aria-modal): Tab/Shift+Tab never leave the input — the dialog
      // key handler cycles the active selection instead (onDialogKey below).
      if (e.key === "Tab") {
        e.preventDefault();
        inputRef.current?.focus({ preventScroll: true });
      }
    };
    const onUp = (e: globalThis.KeyboardEvent) => { if (keyHeldRef.current === e.key) keyHeldRef.current = null; };
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onUp);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onUp);
      const ae = document.activeElement as HTMLElement | null;
      if (prev && prev !== document.body && document.contains(prev)
        && (ae === document.body || ae === null || rootRef.current?.contains(ae)))
        prev.focus({ preventScroll: true });
    };
  }, [exitActionMode, restoreFocus]);

  const sections = useMemo(() => buildPaletteSections({
    projects, graphsByProject, nodes, actions, query: needle, actionMode,
    currentGraphKey, currentGraphTitle, nodeStatuses,
  }), [actionMode, actions, graphsByProject, needle, nodes, projects, currentGraphKey, currentGraphTitle, nodeStatuses]);

  const items = useMemo(() => sections.flatMap((s) => s.items), [sections]);
  const sectionStarts = useMemo(() => {
    const starts: number[] = [];
    let acc = 0;
    for (const s of sections) { starts.push(acc); acc += s.items.length; }
    return starts;
  }, [sections]);

  // Empty query preselects the current graph row; any search defaults to the first (top-bucket) row.
  const defaultIdx = !actionMode && !needle
    ? Math.max(0, items.findIndex((it) => it.current))
    : 0;
  const activeIdx = items.length ? Math.min(activeOverride ?? defaultIdx, items.length - 1) : 0;

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  /** After an Enter-close restores focus to the invoker, a still-held Enter would
   *  re-fire as repeats (then a native button click) on that invoker. Swallow the
   *  held key (capture, both phases) until its keyup; no-op when already released —
   *  e.g. an async revalidation that outlasted the press. Esc-close never arms this. */
  const swallowHeldKey = (key: string) => {
    if (keyHeldRef.current !== key) return;
    const down = (e: globalThis.KeyboardEvent) => { if (e.key === key) { e.preventDefault(); e.stopPropagation(); } };
    const up = (e: globalThis.KeyboardEvent) => {
      if (e.key !== key) return;
      keyHeldRef.current = null;
      e.preventDefault(); e.stopPropagation();
      window.removeEventListener("keydown", down, true);
      window.removeEventListener("keyup", up, true);
    };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
  };

  const activate = async (item: PaletteDisplayItem, viaKey?: string) => {
    if (activatingRef.current) return;
    activatingRef.current = true;
    setErr("");
    try {
      const r = item.kind === "graph" && item.project && item.graph ? await onOpenGraph(item.project.id, item.graph.name)
        : item.kind === "node" && item.node ? await onSelectNode(item.node.id)
        : item.action ? await item.action.run() : undefined;
      if (typeof r === "string" && r) { setErr(r); return; }
    } catch {
      setErr("Something went wrong. Try again.");
      return;
    } finally { activatingRef.current = false; }
    if (viaKey) swallowHeldKey(viaKey);
    // Enter-close returns focus to the invoker too (an action that deliberately
    // moves focus, e.g. Settings focusing its first tab, wins on mount after this).
    restoreFocus();
    onCloseRef.current();
  };

  const onInputKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.repeat || composingRef.current || e.nativeEvent.isComposing) return;
    e.preventDefault();
    keyHeldRef.current = "Enter";
    const it = items[activeIdx];
    if (it) void activate(it, "Enter");
  };
  const onDialogKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const n = paletteNextIndex(e.key, activeIdx, items.length, e.shiftKey);
    if (n !== null) { e.preventDefault(); setActive(n); }
  };

  const optId = (i: number) => `pal-${uid}-opt-${i}`;
  const displayValue = actionMode ? stripPaletteActionPrefix(q) : q;
  const echoQuery = actionMode ? stripPaletteActionPrefix(q).trim() : q.trim();
  const highlightTokens = needle.split(/\s+/).filter(Boolean);
  const headingStyle = { padding: "8px 10px 3px", fontSize: 11, fontWeight: 600, letterSpacing: ".04em", textTransform: "uppercase" as const, color: "var(--muted)" };
  const overflowStyle = { padding: "4px 10px 6px", fontSize: 12, color: "var(--muted)" };

  return (
    <div className="pal-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onCloseRef.current(); }}>
      <div className="pal-dialog" role="dialog" aria-modal="true" aria-label="Command palette" ref={rootRef} onKeyDown={onDialogKey}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, borderBottom: "1px solid var(--line-soft)" }}>
          {actionMode && (
            <button type="button" tabIndex={-1} aria-label="Exit actions mode" onClick={exitActionMode}
              style={{ flex: "none", marginLeft: 12, padding: "2px 8px", borderRadius: 999, fontSize: 12, background: "var(--bg-active)", borderColor: "var(--line)" }}>
              Actions ×
            </button>
          )}
          <input ref={inputRef} className="pal-input" type="text" placeholder="Search graphs and nodes…"
            style={{ flex: "1 1 auto", width: "auto", minWidth: 0, borderBottom: 0 }}
            aria-label="Search graphs, nodes and actions" role="combobox" aria-expanded="true"
            aria-controls={listBoxId} aria-activedescendant={items.length ? optId(activeIdx) : undefined}
            autoComplete="off" spellCheck={false} value={displayValue}
            onChange={(e) => {
              setQ(actionMode ? `>${e.target.value}` : e.target.value);
              setActive(null); setErr("");
            }} onKeyDown={onInputKey}
            onCompositionStart={() => { composingRef.current = true; }}
            onCompositionEnd={() => { composingRef.current = false; }} />
        </div>
        {err && <div className="errors" role="alert">{err}</div>}
        <div className="pal-list" role="listbox" id={listBoxId} aria-label="Results" ref={listRef}>
          {sections.map((sec, si) => (
            <div key={sec.id}>
              {sec.label && <div style={headingStyle}>{sec.label}</div>}
              {sec.items.map((item, j) => {
                const i = (sectionStarts[si] ?? 0) + j;
                const isActive = i === activeIdx;
                return (
                  <div key={item.key}
                    className={"pal-opt" + (isActive ? " active" : "")} role="option" id={optId(i)} tabIndex={-1}
                    aria-selected={isActive} data-active={isActive || undefined}
                    onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => void activate(item)}
                    onKeyDown={(e) => {
                      if (e.repeat || composingRef.current || e.nativeEvent.isComposing) return;
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault(); keyHeldRef.current = e.key; void activate(item, e.key);
                      }
                    }}>
                    <span className="pal-title">{highlightSegments(item.title, highlightTokens).map((seg, k) =>
                      seg.match ? <mark key={k}>{seg.text}</mark> : seg.text)}</span>
                    {item.meta && <span className="pal-sub">{item.meta}</span>}
                  </div>
                );
              })}
              {sec.overflow > 0 && <div style={overflowStyle} aria-hidden="true">+{sec.overflow} more — refine your search</div>}
              {sec.id === "actions" && !actionMode && !needle && (
                <div style={overflowStyle} aria-hidden="true">type &gt; for all actions</div>
              )}
            </div>
          ))}
          {!items.length && (
            <div className="pal-empty" role="status">
              {needle
                ? actionMode
                  ? `No matches for "${echoQuery}" — try fewer words, or press Esc for search`
                  : `No matches for "${echoQuery}" — try fewer words`
                : "No matches"}
            </div>
          )}
        </div>
        <div className="pal-foot">{actionMode
          ? "↑↓ Tab Navigate · Home/End First/Last · Enter Run · Esc Back to search"
          : "↑↓ Tab Navigate · Home/End First/Last · Enter Open · Esc Close · > Actions"}</div>
      </div>
    </div>
  );
}
