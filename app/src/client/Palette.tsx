import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { graphTitle } from "../shared/graphTitle.ts";
import type { GraphNode } from "../shared/types.ts";
import { graphStatusKind, searchGraphs, splitFlatGraphs } from "./sidebarOrder.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";

/** A command the palette can run on Enter; App builds these from its existing handlers.
 *  `run` may revalidate asynchronously first: resolving to a string keeps the palette
 *  open and shows it inline (e.g. "That graph no longer exists"); void closes it. */
export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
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

type Item =
  | { type: "graph"; project: ProjectSummary; graph: GraphSummary }
  | { type: "node"; node: GraphNode }
  | { type: "action"; action: PaletteAction };

/** Graph results are capped at 25 and node results at 10, in empty and search modes alike. */
const GRAPH_CAP = 25;
const NODE_CAP = 10;

export function Palette({ onClose, projects, graphsByProject, nodes, actions, onOpenGraph, onSelectNode }: {
  onClose: () => void;
  projects: ProjectSummary[];
  graphsByProject: Record<string, GraphSummary[] | undefined>;
  /** Nodes of the currently open graph ([] when none / drafting). */
  nodes: GraphNode[];
  actions: PaletteAction[];
  /** Resolve to a string to keep the palette open with that inline error (stale item). */
  onOpenGraph: (projectId: string, graphName: string) => void | string | Promise<void | string>;
  onSelectNode: (nodeId: string) => void | string | Promise<void | string>;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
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

  // Focus the input on open; on close give focus back to whatever had it — unless
  // activating an item moved focus somewhere deliberate (e.g. Settings), mirroring
  // the Sidebar confirm-focus pattern (restore only from body / inside the palette).
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    prevRef.current = prev;
    inputRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); restoreFocus(); onCloseRef.current(); }
      // Focus trap (aria-modal): Tab/Shift+Tab cycle input -> options -> input, never out to the background.
      if (e.key === "Tab") {
        e.preventDefault();
        const els = [inputRef.current, ...Array.from(rootRef.current?.querySelectorAll<HTMLElement>('[role="option"]') ?? [])]
          .filter((el): el is HTMLElement => !!el);
        if (!els.length) return;
        const cur = els.indexOf(document.activeElement as HTMLElement);
        const next = e.shiftKey
          ? (cur <= 0 ? els.length - 1 : cur - 1)
          : (cur < 0 || cur === els.length - 1 ? 0 : cur + 1);
        els[next]?.focus({ preventScroll: true });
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
  }, []);

  const { actionMode, needle } = parsePaletteQuery(q);

  const items = useMemo<Item[]>(() => {
    const acts: Item[] = actions
      .filter((a) => (!a.plainOnly || (!actionMode && !!needle))
        && (!needle || a.label.toLowerCase().includes(needle) || a.id.toLowerCase().includes(needle) || (a.hint ?? "").toLowerCase().includes(needle)))
      .map((action) => ({ type: "action", action }));
    if (actionMode) return acts;
    let graphEntries = searchGraphs(projects, graphsByProject, needle);
    if (!needle) {
      const f = splitFlatGraphs(projects, graphsByProject);
      graphEntries = [...f.unfinished, ...f.finished];
    }
    const graphs: Item[] = graphEntries.slice(0, GRAPH_CAP).map(({ project, graph }) => ({ type: "graph", project, graph }));
    const matchingNodes: Item[] = nodes
      .filter((n) => !needle
        || n.title.toLowerCase().includes(needle)
        || n.id.toLowerCase().includes(needle)
        || (n.kind ?? "agent").toLowerCase().includes(needle))
      .slice(0, NODE_CAP)
      .map((node) => ({ type: "node", node }));
    return [...graphs, ...matchingNodes, ...acts];
  }, [actionMode, actions, graphsByProject, needle, nodes, projects]);

  const activeIdx = items.length ? Math.min(active, items.length - 1) : 0;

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

  const activate = async (item: Item, viaKey?: string) => {
    if (activatingRef.current) return;
    activatingRef.current = true;
    setErr("");
    try {
      const r = item.type === "graph" ? await onOpenGraph(item.project.id, item.graph.name)
        : item.type === "node" ? await onSelectNode(item.node.id)
        : await item.action.run();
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
    if (e.key === "ArrowDown") { e.preventDefault(); if (items.length) setActive((a) => (a + 1) % items.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (items.length) setActive((a) => (a - 1 + items.length) % items.length); }
  };

  const optId = (i: number) => `pal-${uid}-opt-${i}`;

  return (
    <div className="pal-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onCloseRef.current(); }}>
      <div className="pal-dialog" role="dialog" aria-modal="true" aria-label="Command palette" ref={rootRef} onKeyDown={onDialogKey}>
        <input ref={inputRef} className="pal-input" type="text" placeholder="Search graphs and nodes…"
          aria-label="Search graphs, nodes and actions" role="combobox" aria-expanded="true"
          aria-controls={listBoxId} aria-activedescendant={items.length ? optId(activeIdx) : undefined}
          autoComplete="off" spellCheck={false} value={q}
          onChange={(e) => { setQ(e.target.value); setActive(0); setErr(""); }} onKeyDown={onInputKey}
          onCompositionStart={() => { composingRef.current = true; }}
          onCompositionEnd={() => { composingRef.current = false; }} />
        {err && <div className="errors" role="alert">{err}</div>}
        <div className="pal-list" role="listbox" id={listBoxId} aria-label="Results" ref={listRef}>
          {items.map((item, i) => {
            const isActive = i === activeIdx;
            const [title, sub] = item.type === "graph"
              ? [graphTitle(item.graph.name, item.graph.title), `${item.project.name} · ${graphStatusKind(item.graph) === "draft" ? "not run yet" : graphStatusKind(item.graph)}`]
              : item.type === "node"
                ? [item.node.title, `${item.node.kind ?? "agent"} · lane ${item.node.id}`]
                : [item.action.label, item.action.hint ?? ""];
            return (
              <div key={item.type === "graph" ? `g:${item.project.id}/${item.graph.name}` : item.type === "node" ? `n:${item.node.id}` : `a:${item.action.id}`}
                className={"pal-opt" + (isActive ? " active" : "")} role="option" id={optId(i)} tabIndex={-1}
                aria-selected={isActive} data-active={isActive || undefined}
                onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => void activate(item)}
                onKeyDown={(e) => {
                  if (e.repeat || composingRef.current || e.nativeEvent.isComposing) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault(); keyHeldRef.current = e.key; void activate(item, e.key);
                  }
                }}>
                <span className="pal-title">{title}</span>
                {sub && <span className="pal-sub">{sub}</span>}
              </div>
            );
          })}
          {!items.length && <div className="pal-empty" role="status">No matches</div>}
        </div>
        <div className="pal-foot">↑↓ Navigate · Enter Open · Esc Close · &gt; Actions</div>
      </div>
    </div>
  );
}
