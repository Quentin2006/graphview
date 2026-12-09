import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { graphTitle } from "../shared/graphTitle.ts";
import type { GraphNode } from "../shared/types.ts";
import { graphStatusKind, searchGraphs, splitFlatGraphs } from "./sidebarOrder.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";

/** A command the palette can run on Enter; App builds these from its existing handlers. */
export interface PaletteAction {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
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
  onOpenGraph: (projectId: string, graphName: string) => void;
  onSelectNode: (nodeId: string) => void;
}) {
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const downOnBackdrop = useRef(false);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const uid = useId().replace(/:/g, "");
  const listBoxId = `pal-${uid}-list`;

  // Focus the input on open; on close give focus back to whatever had it — unless
  // activating an item moved focus somewhere deliberate (e.g. Settings), mirroring
  // the Sidebar confirm-focus pattern (restore only from body / inside the palette).
  useEffect(() => {
    const prev = document.activeElement as HTMLElement | null;
    inputRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); onCloseRef.current(); }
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
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      const ae = document.activeElement as HTMLElement | null;
      if (prev && prev !== document.body && document.contains(prev)
        && (ae === document.body || ae === null || rootRef.current?.contains(ae)))
        prev.focus({ preventScroll: true });
    };
  }, []);

  const actionMode = q.startsWith(">");
  const needle = (actionMode ? q.slice(1) : q).trim().toLowerCase();

  const items = useMemo<Item[]>(() => {
    const acts: Item[] = actions
      .filter((a) => !needle || a.label.toLowerCase().includes(needle) || (a.hint ?? "").toLowerCase().includes(needle))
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

  const activate = (item: Item) => {
    if (item.type === "graph") onOpenGraph(item.project.id, item.graph.name);
    else if (item.type === "node") onSelectNode(item.node.id);
    else item.action.run();
    onCloseRef.current();
  };

  const onInputKey = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") { e.preventDefault(); const it = items[activeIdx]; if (it) activate(it); }
    // Arrows live on the dialog container below, so they work from the input and from a focused option alike.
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
        <input ref={inputRef} className="pal-input" type="text" placeholder="Search graphs and nodes… (type > for actions)"
          aria-label="Search graphs, nodes and actions" role="combobox" aria-expanded="true"
          aria-controls={listBoxId} aria-activedescendant={items.length ? optId(activeIdx) : undefined}
          autoComplete="off" spellCheck={false} value={q}
          onChange={(e) => { setQ(e.target.value); setActive(0); }} onKeyDown={onInputKey} />
        <div className="pal-list" role="listbox" id={listBoxId} aria-label="Results" ref={listRef}>
          {items.map((item, i) => {
            const isActive = i === activeIdx;
            const [title, sub] = item.type === "graph"
              ? [graphTitle(item.graph.name, item.graph.title), `${item.project.name} · ${graphStatusKind(item.graph)}`]
              : item.type === "node"
                ? [item.node.title, `${item.node.kind ?? "agent"} · ${item.node.id}`]
                : [item.action.label, item.action.hint ?? "Action"];
            return (
              <div key={item.type === "graph" ? `g:${item.project.id}/${item.graph.name}` : item.type === "node" ? `n:${item.node.id}` : `a:${item.action.id}`}
                className={"pal-opt" + (isActive ? " active" : "")} role="option" id={optId(i)} tabIndex={-1}
                aria-selected={isActive} data-active={isActive || undefined}
                onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onClick={() => activate(item)}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); activate(item); } }}>
                <span className="pal-title">{title}</span>
                <span className="pal-sub">{sub}</span>
              </div>
            );
          })}
          {!items.length && <div className="pal-empty" role="status">No matches</div>}
        </div>
        <div className="pal-foot">↑↓ move · ↵ open · esc close · &gt; actions · ⌘1–9 jump to graph</div>
      </div>
    </div>
  );
}
