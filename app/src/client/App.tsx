import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import { NODE_W } from "./layout.ts";
import { maxAttemptRaiseIds, needsUser, type LiveRunState } from "../shared/runstate.ts";
import { isHeldStatus, ST, type RunNodeStatus } from "./status.ts";
import { graphTitle } from "../shared/graphTitle.ts";
import { backEdges, validateGraph } from "../shared/validate.ts";
import { openGraphState, startDraftState } from "./draft.ts";
import { subscribeRunStream } from "./runStream.ts";
import { createDraftPersist, type DraftPersist } from "./draftPersist.ts";
import { parseDeepLink, parseViewUrl, pushViewUrl, serializeViewUrl, stripDeepLink, type DeepLink } from "./deepLink.ts";
import { api, ApiError, humanError, isNetworkError, projectApi, type FleetItem, type GraphData, type GraphSummary, type ProjectSummary } from "./api.ts";
import { FleetInbox } from "./FleetInbox.tsx";
import { Canvas, type CanvasMode, type FitPadding, type Selection } from "./Canvas.tsx";
import { GraphOutline } from "./GraphOutline.tsx";
import { buildPlanDiagramHtml } from "./PlanDiagram.tsx";
import { graphAccessFlags } from "./proposalDiff.ts";
import { diffGraph } from "../shared/graphdiff.ts";
import { ProposalDiff } from "./ProposalDiff.tsx";
import {
  disableNotifications, enableNotifications, getNotifyPrefs, notifyPermission, updateTabAttention, useNotifier,
  type GraphSnapshot, type NotifyPermission,
} from "./notifications.ts";
import { ArchitectPanel, NewGraphPanel, NodePanel, PanelTabs, type PanelTab } from "./Panels.tsx";
import { drawerVisible, phoneViewAfterSelect, useIsMobile, type PhoneView } from "./mobile.ts";
import { escapeHeld } from "./escapeOwnership.ts";
import { SettingsDialog, type SettingsTab } from "./SettingsDialog.tsx";
import { useEscapeClose } from "./modalEscape.ts";
import { useModels } from "./settingsApi.ts";
import { Icon, Sidebar, type ActivityRow, type NotifyState } from "./Sidebar.tsx";
import { Palette, type PaletteAction } from "./Palette.tsx";
import { panelInbox, usageAmountLabel, usageTitle } from "./kinds.ts";
import { isNeverRunGraph, pruneProjectLists, searchGraphs, splitFlatGraphs } from "./sidebarOrder.ts";
import type { LibrarySummary, PartEntry } from "../shared/library.ts";
import type { Graph } from "../shared/types.ts";
import type { DigestEvent } from "../shared/digest.ts";
import { createReturnDigestTracker, persistDigestDismissal, shouldRenderDigestBanner } from "../shared/resume.ts";

const LS_CURRENT = "graphview:current";
const LS_PANEL_W = "graphview:panel-w";
const LS_SB_W = "graphview:sidebar-w";
const LS_SIDEBAR = "graphview:sidebar-collapsed";
const LS_MINIMAP = "graphview:minimap";
const LS_EDGE_LABELS = "graphview:edgelabels";
const LS_LAST_ACTIVE = "graphview:last-active";
const LS_DIGEST_DISMISSED = "graphview:digest-dismissed";
const LS_OUTLINE = "graphview:outline";
type MinimapPref = "auto" | "on" | "off";
type OnOff = "on" | "off";
const HIDDEN_POLL_MS = 10_000;
function lsGet(key: string): string | null {
  try { return localStorage.getItem(key); } catch { return null; }
}
function lsSet(key: string, value: string) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}
function lsJson<T>(key: string, fallback: T): T {
  try { const v = lsGet(key); return v ? (JSON.parse(v) as T) : fallback; } catch { return fallback; }
}

/* Per-graph draft persistence: keys `graphview:draft:<kind>:<graphKey>[:<nodeId>]`. */
const DRAFT_CAP = 100_000;
const draftKey = (kind: string, graphKey: string, nodeId?: string) =>
  `graphview:draft:${kind}:${graphKey}${nodeId ? `:${nodeId}` : ""}`;
function lsDraftRemove(key: string) {
  try { localStorage.removeItem(key); } catch { /* storage unavailable */ }
}
/** JSON draft read: invalid JSON or a wrong shape is pruned and yields the fallback. */
function lsDraftJson<T>(key: string, fallback: T, valid: (v: unknown) => v is T): T {
  const raw = lsGet(key);
  if (raw === null) return fallback;
  try {
    const v: unknown = JSON.parse(raw);
    if (valid(v)) return v;
  } catch { /* prune below */ }
  lsDraftRemove(key);
  return fallback;
}

/** Shareable view route, or legacy notification query, captured once at boot. */
const bootLink = ((): DeepLink | null => {
  if (typeof window === "undefined") return null;
  const pathLink = window.location.pathname.startsWith("/p/");
  const link = pathLink ? parseViewUrl(window.location.href) : parseDeepLink(window.location.search);
  if (!link) return null;
  if (!pathLink) try { window.history.replaceState(null, "", stripDeepLink(window.location.href)); } catch { /* keep the URL */ }
  return link;
})();

interface Current { projectId: string; name: string | null }

/** Count raised nodes even if there is no corresponding inbox item in the snapshot. */
function countRunAttention(run: LiveRunState | null): number {
  if (!run) return 0;
  const open = run.inbox.filter((i) => !i.resolved);
  // A raise the Architect is still handling does not need the user yet.
  const represented = new Set(open.map((i) => i.node));
  // Subgraph rollups mirror their children: counting them would double the attention badge.
  return open.filter(needsUser).length + Object.entries(run.nodes).filter(([id, n]) => !n.subgraph && isHeldStatus(n.status) && !represented.has(id)).length;
}

const NO_STATUSES: Record<string, RunNodeStatus> = {};

const PANEL_MIN = 320;
const PANEL_DEFAULT = 440;
const PANEL_MAX = 900;

const SB_MIN = 160;
const SB_DEFAULT = 256;
const SB_MAX = 420;

/** Canvas | drag handle | right panel. The panel width is the CSS variable --panel-w on <main>. */
function Workspace({ canvas, panel, phoneView }: { canvas: ReactNode; panel: ReactNode; phoneView: PhoneView }) {
  const mainRef = useRef<HTMLElement>(null);
  const drag = useRef<{ x: number; w: number } | null>(null);
  // First visit (no stored width) at <=1100px starts compact (320px); a stored width always wins.
  const [pref, setPref] = useState(() => {
    const raw = lsGet(LS_PANEL_W);
    const n = Number(raw);
    if (raw !== null && Number.isFinite(n) && n > 0) return n;
    return typeof window !== "undefined" && window.innerWidth <= 1100 ? PANEL_MIN : PANEL_DEFAULT;
  });
  // Persist only after a user resize (drag / keys / reset), never the mount-time default.
  const panelTouched = useRef(false);
  const [mainW, setMainW] = useState(0);
  const [resizing, setResizing] = useState(false);

  // main's width changes with the window and with the sidebar (collapse animation): the effective width is
  // re-clamped on every change, while the preferred width is kept.
  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    setMainW(el.clientWidth);
    const ro = new ResizeObserver(() => setMainW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const max = mainW ? Math.max(PANEL_MIN, Math.min(PANEL_MAX, Math.floor(mainW * 0.7))) : PANEL_MAX;
  const clamp = (w: number) => Math.round(Math.max(PANEL_MIN, Math.min(max, w)));
  const width = clamp(pref);

  useEffect(() => { if (!resizing && panelTouched.current) lsSet(LS_PANEL_W, String(pref)); }, [pref, resizing]);

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, w: width };
    setResizing(true);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) { panelTouched.current = true; setPref(clamp(d.w + d.x - e.clientX)); }
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setResizing(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowLeft") { e.preventDefault(); panelTouched.current = true; setPref(clamp(width + step)); }
    else if (e.key === "ArrowRight") { e.preventDefault(); panelTouched.current = true; setPref(clamp(width - step)); }
  };

  return (
    <main ref={mainRef} className={(resizing ? "resizing " : "") + "phone-" + phoneView} style={{ "--panel-w": `${width}px` } as CSSProperties}>
      {canvas}
      <div className="resizer" role="separator" aria-orientation="vertical" aria-label="Resize panel" tabIndex={0}
        aria-valuenow={width} aria-valuemin={PANEL_MIN} aria-valuemax={max} title="Drag to resize (double-click to reset)"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key}
        onDoubleClick={() => { panelTouched.current = true; setPref(PANEL_DEFAULT); }} />
      {panel}
    </main>
  );
}

interface PartDetail { entries: string[]; exits: Array<{ node: string; route?: string }>; nodes: number; titles: Record<string, string> }
interface TemplateDetail { titles: string[]; count: number }

/** Tab trap for a modal dialog (Settings/Palette pattern): cycle its visible controls, never out to the page behind. */
function trapTab(e: KeyboardEvent<HTMLDivElement>, root: HTMLElement | null) {
  if (e.key !== "Tab" || !root) return;
  const els = [...root.querySelectorAll<HTMLElement>(
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
    .filter((el) => el.getClientRects().length > 0);
  if (!els.length) return;
  e.preventDefault();
  const cur = els.indexOf(document.activeElement as HTMLElement);
  const next = e.shiftKey
    ? (cur <= 0 ? els.length - 1 : cur - 1)
    : (cur < 0 || cur === els.length - 1 ? 0 : cur + 1);
  els[next]?.focus({ preventScroll: true });
}

/** Library front door: templates, parts to insert, save-as-template and bundle import, for the current project. */
function LibraryDialog({ projectId, hasGraphs, onClose, onUseTemplate, insertDisabledReason, onInsertPart, currentGraph, currentGraphTitle, onOpenGraph, onAnnounce }: {
  projectId: string | null; projectName?: string;
  /** Parts stay hidden until the user has at least one graph (first-run streamlining). */
  hasGraphs: boolean;
  onClose: () => void; onUseTemplate: (projectId: string, templateName: string) => void;
  /** Why "Insert into this graph" is unavailable (no graph open / running / legacy), "" when insertable. */
  insertDisabledReason?: string;
  /** Splice a full part entry into the open graph and PUT it; resolves to validation errors ([] = inserted). */
  onInsertPart?: (part: PartEntry, projectId: string) => Promise<string[]>;
  /** Open saved graph for "Save current graph as template" (null when none or drafting). */
  currentGraph?: Graph | null;
  currentGraphTitle?: string;
  /** Open an imported graph by name in this project. */
  onOpenGraph?: (projectId: string, name: string) => void;
  onAnnounce?: (msg: string) => void;
}) {
  const [templates, setTemplates] = useState<LibrarySummary[]>([]);
  const [parts, setParts] = useState<LibrarySummary[]>([]);
  const [partDetails, setPartDetails] = useState<Record<string, PartDetail>>({});
  const [templateDetails, setTemplateDetails] = useState<Record<string, TemplateDetail>>({});
  const [loading, setLoading] = useState(!!projectId);
  const [error, setError] = useState("");
  const [inserting, setInserting] = useState<string | null>(null);
  const [partErrors, setPartErrors] = useState<Record<string, string[]>>({});
  const [showSaveTemplate, setShowSaveTemplate] = useState(false);
  const [tplName, setTplName] = useState("");
  const [tplDesc, setTplDesc] = useState("");
  const [tplErrors, setTplErrors] = useState<string[]>([]);
  const [savingTpl, setSavingTpl] = useState(false);
  const [savedNote, setSavedNote] = useState("");
  const [importError, setImportError] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const importRef = useRef<HTMLInputElement>(null);
  const downOnBackdrop = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  useEffect(() => {
    if (!projectId) { setLoading(false); return; }
    let dead = false;
    setLoading(true); setError("");
    // Parts list mirrors libraryApi's project route (libraryApi.ts only exposes templates).
    const base = `/api/projects/${encodeURIComponent(projectId)}`;
    const listParts = () => fetch(`${base}/library?kind=part`).then(async (r) => {
      const body = await r.json().catch(() => ({})) as { items?: LibrarySummary[]; errors?: string[] };
      if (!r.ok) throw new Error(body.errors?.[0] ?? r.statusText);
      return body.items ?? [];
    });
    (async () => {
      try {
        const [t, p] = await Promise.all([projectApi(projectId).listTemplates(), listParts()]);
        if (dead) return;
        setTemplates(t.items); setParts(p);
        // Summaries carry no entries/exits or graph nodes: fetch each full entry for its one-line summary.
        const getEntry = (kind: "part" | "template", name: string) =>
          fetch(`${base}/library/${kind}/${encodeURIComponent(name)}`).then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))));
        const [details, tplResults] = await Promise.all([
          Promise.allSettled(p.map((s) => getEntry("part", s.name))),
          Promise.allSettled(t.items.map((s) => getEntry("template", s.name))),
        ]);
        if (dead) return;
        const byName: Record<string, PartDetail> = {};
        details.forEach((d, i) => {
          if (d.status !== "fulfilled") return;
          const e = d.value as { entries?: string[]; exits?: PartDetail["exits"]; nodes?: Array<{ id?: unknown; title?: unknown }> };
          const titles: Record<string, string> = {};
          if (Array.isArray(e.nodes)) for (const n of e.nodes) if (typeof n?.id === "string") titles[n.id] = typeof n.title === "string" && n.title.trim() ? n.title : n.id;
          byName[p[i]!.name] = { entries: Array.isArray(e.entries) ? e.entries : [], exits: Array.isArray(e.exits) ? e.exits : [], nodes: Array.isArray(e.nodes) ? e.nodes.length : 0, titles };
        });
        setPartDetails(byName);
        const tplByName: Record<string, TemplateDetail> = {};
        tplResults.forEach((d, i) => {
          if (d.status !== "fulfilled") return;
          const nodes = (d.value as { graph?: { nodes?: Array<{ id?: unknown; title?: unknown }> } })?.graph?.nodes;
          if (!Array.isArray(nodes)) return;
          tplByName[t.items[i]!.name] = {
            titles: nodes.map((n) => (typeof n.title === "string" && n.title.trim() ? n.title : typeof n.id === "string" ? n.id : "")).filter(Boolean),
            count: nodes.length,
          };
        });
        setTemplateDetails(tplByName);
      } catch (e) { if (!dead) setError(humanError(e)); }
      finally { if (!dead) setLoading(false); }
    })();
    return () => { dead = true; };
  }, [projectId]);
  const scope = (s: LibrarySummary) => `${s.scope}${s.source === "builtin" ? " · built-in" : ""}`;
  const prettyId = (titles: Record<string, string> | undefined, id: string) =>
    titles?.[id] || id.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());
  const librarySlug = (s: string) =>
    s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "").replace(/-{2,}/g, "-").slice(0, 64).replace(/-+$/, "");
  const templatePreview = (t: LibrarySummary): string => {
    const extra = t as LibrarySummary & { nodeTitles?: string[]; steps?: number; count?: number; nodes?: Array<{ title?: string }> };
    const loaded = templateDetails[t.name];
    const titles = (Array.isArray(extra.nodeTitles) ? extra.nodeTitles : undefined) ?? loaded?.titles
      ?? extra.nodes?.map((n) => n.title ?? "").filter(Boolean) ?? [];
    const count = loaded?.count ?? extra.count ?? extra.steps ?? extra.nodes?.length ?? titles.length;
    if (titles.length) return count > 4 ? `${titles.slice(0, 4).join(" → ")} … (${count} steps)` : titles.join(" → ");
    return count > 0 ? `${count} step${count === 1 ? "" : "s"}` : "";
  };
  const insertReason = insertDisabledReason?.trim() ? insertDisabledReason : (!onInsertPart ? "Insert is unavailable here." : "");
  const insertPart = async (s: LibrarySummary) => {
    if (!projectId || !onInsertPart || inserting !== null) return;
    setInserting(s.name);
    setPartErrors((prev) => ({ ...prev, [s.name]: [] }));
    try {
      const entry = await projectApi(projectId).getPart(s.name) as PartEntry;
      const errs = await onInsertPart(entry, projectId);
      if (errs.length) { setPartErrors((prev) => ({ ...prev, [s.name]: errs })); return; }
      onClose(); // App announced the insert; the dialog closes on success only.
    } catch (e) {
      setPartErrors((prev) => ({ ...prev, [s.name]: e instanceof ApiError ? e.errors.map(humanError) : [humanError(e)] }));
    } finally { setInserting(null); }
  };
  const openSaveTemplate = () => {
    setTplName(librarySlug(currentGraphTitle?.trim() || currentGraph?.name || "") || "template");
    setTplDesc(""); setTplErrors([]); setSavedNote(""); setShowSaveTemplate(true);
  };
  const saveAsTemplate = async () => {
    if (!projectId || !currentGraph || savingTpl) return;
    const name = librarySlug(tplName.trim()) || "template";
    const titleText = currentGraphTitle?.trim() || name.replace(/[-_]+/g, " ").replace(/^./, (c) => c.toUpperCase());
    setTplErrors([]); setSavingTpl(true);
    try {
      await projectApi(projectId).saveTemplate({
        kind: "template", name, title: titleText, description: tplDesc.trim(), version: 1, graph: currentGraph,
      });
      setShowSaveTemplate(false);
      setSavedNote(`Saved "${titleText}" as a template.`);
      onAnnounce?.(`Saved ${titleText} as a template`);
      const t = await projectApi(projectId).listTemplates().catch(() => null);
      if (t) setTemplates(t.items);
    } catch (e) {
      setTplErrors(e instanceof ApiError ? e.errors.map(humanError) : [humanError(e)]);
    } finally { setSavingTpl(false); }
  };
  const onImportFile = async (input: HTMLInputElement) => {
    const file = input.files?.[0];
    input.value = "";
    if (!file || !projectId || importing) return;
    setImportError(""); setImporting(true);
    try {
      let parsed: unknown;
      try { parsed = JSON.parse(await file.text()); } catch { throw new Error("That file isn't valid JSON."); }
      const graphRaw = (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) && "graph" in parsed)
        ? (parsed as { graph?: unknown }).graph : parsed;
      if (typeof graphRaw !== "object" || graphRaw === null || Array.isArray(graphRaw)) throw new Error("That file doesn't contain a graph.");
      const result = await projectApi(projectId).importGraph(graphRaw as Graph);
      if (onOpenGraph) onOpenGraph(projectId, result.name);
      else { onAnnounce?.(`Imported graph ${result.title}`); onClose(); }
    } catch (e) {
      setImportError(e instanceof ApiError ? e.errors.join("; ") : humanError(e));
    } finally { setImporting(false); }
  };
  const onImportUrl = async () => {
    const url = importUrl.trim();
    if (!projectId || importing || !url) return;
    setImportError(""); setImporting(true);
    try {
      const result = await projectApi(projectId).importGraphFromUrl(url);
      if (onOpenGraph) onOpenGraph(projectId, result.name);
      else { onAnnounce?.(`Imported graph ${result.title}`); onClose(); }
    } catch (e) {
      setImportError(e instanceof ApiError ? e.errors.join("; ") : humanError(e));
    } finally { setImporting(false); }
  };
  return (
    <div className="set-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label="Library" style={{ display: "block" }} ref={dialogRef} onKeyDown={(e) => trapTab(e, dialogRef.current)}>
        <div className="set-body" style={{ textAlign: "left" }}>
          <button type="button" className="iconbtn set-x" aria-label="Close library" title="Close" autoFocus onClick={onClose}>×</button>
          <section className="set-sec">
            <h3>Library</h3>
            <div className="set-help">Project entries live in this project; global/built-in are available everywhere.</div>
            {!projectId && <div className="set-note">Add a project folder from the sidebar to browse the library.</div>}
            {error && <div className="errors">{error}</div>}
            {loading && <div className="set-note">Loading…</div>}
            {!loading && projectId && <>
              <h4>Templates</h4>
              <div className="set-help">A whole graph to start from.</div>
              {templates.map((t) => (
                <div className="set-card" key={t.id}>
                  <div className="set-card-head"><div className="set-card-title">{t.title}</div><span className="pill">{scope(t)}</span></div>
                  <div className="set-help">{t.description}</div>
                  {templatePreview(t) && <div className="set-help">{templatePreview(t)}</div>}
                  <div className="set-actions"><button type="button" className="sm primary" onClick={() => onUseTemplate(projectId, t.name)}>Start new graph from this template</button></div>
                </div>
              ))}
              {!templates.length && <div className="set-note">No templates yet.</div>}
              {hasGraphs && <>
              <h4>Parts</h4>
              <div className="set-help">A reusable chunk to insert into the current graph.</div>
              {parts.map((s) => {
                const d = partDetails[s.name];
                const errs = partErrors[s.name] ?? [];
                return (
                  <div className="set-card" key={s.id}>
                    <div className="set-card-head"><div className="set-card-title">{s.title}</div><span className="pill">{scope(s)}</span></div>
                    <div className="set-help">{s.description}</div>
                    {d && <div className="set-help">Starts at {d.entries.map((id) => prettyId(d.titles, id)).join(", ") || "—"} → ends at {d.exits.map((x) => (x.route ? `${prettyId(d.titles, x.node)} (${x.route})` : prettyId(d.titles, x.node))).join(", ") || "—"} · {d.nodes} step{d.nodes === 1 ? "" : "s"}</div>}
                    <div className="set-actions"><button type="button" className="sm primary" disabled={!!insertReason || inserting !== null} onClick={() => void insertPart(s)}>{inserting === s.name ? "Inserting…" : "Insert into this graph"}</button></div>
                    {insertReason && <div className="set-help">{insertReason}</div>}
                    {errs.length > 0 && <div className="errors">{errs.join("; ")}</div>}
                  </div>
                );
              })}
              {!parts.length && <div className="set-note">No parts yet.</div>}
              </>}
            </>}
            <div className="set-actions set-footer">
              <button type="button" className="sm" disabled={!projectId || !currentGraph} onClick={openSaveTemplate}>Save current graph as template…</button>
              <input ref={importRef} type="file" accept=".json,application/json" style={{ display: "none" }} aria-label="Import graph bundle file" onChange={(e) => { void onImportFile(e.currentTarget); }} />
              <button type="button" className="sm" disabled={!projectId || importing} onClick={() => importRef.current?.click()}>{importing ? "Importing…" : "Import graph bundle…"}</button>
              <input aria-label="Import graph from URL" placeholder="https://example.com/graph.json" value={importUrl} disabled={!projectId || importing}
                onChange={(e) => setImportUrl(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") void onImportUrl(); }} />
              <button type="button" className="sm" disabled={!projectId || importing || !importUrl.trim()} onClick={() => void onImportUrl()}>{importing ? "Importing…" : "Import from URL"}</button>
              {!currentGraph && <span className="set-help">Open a saved graph to save it as a template.</span>}
            </div>
            {savedNote && <div className="set-note">{savedNote}</div>}
            {importError && <div className="errors">{importError}</div>}
            {showSaveTemplate && currentGraph && (
              <div className="set-card">
                <div className="set-card-head"><div className="set-card-title">Save as template</div></div>
                <div className="set-help">Name and a one-line description for this project’s library.</div>
                <div className="set-row">
                  <div className="set-row-label"><div className="set-row-name">Name</div></div>
                  <div className="set-row-ctl"><input aria-label="Template name" value={tplName} onChange={(e) => setTplName(e.target.value)} /></div>
                </div>
                <div className="set-row">
                  <div className="set-row-label"><div className="set-row-name">Description</div></div>
                  <div className="set-row-ctl"><input aria-label="Template description" value={tplDesc} onChange={(e) => setTplDesc(e.target.value)} /></div>
                </div>
                {tplErrors.length > 0 && <div className="errors">{tplErrors.join("; ")}</div>}
                <div className="set-actions">
                  <button type="button" className="sm primary" disabled={savingTpl || !tplName.trim() || !tplDesc.trim()} onClick={() => void saveAsTemplate()}>{savingTpl ? "Saving…" : "Save template"}</button>
                  <button type="button" className="sm" disabled={savingTpl} onClick={() => setShowSaveTemplate(false)}>Cancel</button>
                </div>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}

const SHORTCUT_GROUPS: Array<{ group: string; rows: Array<[string, string]> }> = [
  { group: "Global", rows: [
    ["⌘K", "Open the command palette"],
    ["⌘,", "Settings"],
    ["⌘N", "New graph"],
    ["⌘B", "Toggle sidebar"],
    ["⌘O", "Toggle the text outline of the graph"],
    ["⌘1–9, ⌘0", "Jump to graph 1–9 in the sidebar (⌘0 = 10th)"],
    ["?", "This list"],
    ["Esc", "Close dialogs"],
  ] },
  { group: "Lists", rows: [
    ["/", "Focus the graph filter"],
    ["↑↓", "Move in the palette and sidebar"],
    ["Tab / Shift+Tab", "Next / previous in the palette"],
    ["Home / End", "First / last in the palette"],
    ["Enter", "Open the selection (filter: first result)"],
  ] },
  { group: "Outline", rows: [
    ["↑↓", "Move between nodes"],
    ["→ / ←", "Expand a subgraph / collapse or jump to its parent"],
    ["Home / End", "First / last node"],
    ["Enter", "Open the focused node"],
  ] },
  { group: "Canvas", rows: [
    ["⌘/Ctrl+F", "Find node (canvas focused); Esc closes"],
    ["+ / −", "Zoom (canvas focused)"],
    ["f / 0", "Fit view"],
    ["←↑→↓", "Move between nodes (node focused)"],
    ["Enter / Space", "Select the focused node"],
    ["Esc", "Back to the Architect"],
  ] },
  { group: "Editing", rows: [
    ["Enter", "Send (in composers)"],
    ["Shift+Enter", "New line"],
    ["Esc", "Leave the composer (draft kept)"],
    ["⌘↵", "In composers: opposite action (queue/interrupt, dispatch & new draft)"],
    ["Ctrl/⌘S", "Save node edits"],
  ] },
];

/** Keyboard shortcuts reference (? key or the palette action). */
function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  const downOnBackdrop = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) { e.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="set-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" style={{ display: "block" }} ref={dialogRef} onKeyDown={(e) => trapTab(e, dialogRef.current)}>
        <div className="set-body" style={{ textAlign: "left" }}>
          <button type="button" className="iconbtn set-x" aria-label="Close shortcuts" title="Close" onClick={onClose}>×</button>
          <section className="set-sec">
            <h3>Keyboard shortcuts</h3>
            {SHORTCUT_GROUPS.map(({ group, rows }) => (
              <div key={group}>
                <h4>{group}</h4>
                {rows.map(([keys, desc]) => (
                  <div className="set-row" key={keys + desc}>
                    <div className="set-row-label">
                      <div className="set-row-name">{keys}</div>
                      <div className="set-help">{desc}</div>
                    </div>
                  </div>
                ))}
              </div>
            ))}
            <div className="set-actions"><button type="button" className="sm primary" autoFocus onClick={onClose}>Close</button></div>
          </section>
        </div>
      </div>
    </div>
  );
}

const CONNECT_PROVIDERS: Array<{ id: string; title: string; benefit: string; primary: string; keyLink?: string }> = [
  { id: "anthropic", title: "Anthropic", benefit: "Uses your Claude subscription, or an Anthropic API key billed per token.", primary: "Sign in", keyLink: "or paste an API key" },
  { id: "openai", title: "OpenAI", benefit: "Uses your ChatGPT subscription, or an OpenAI API key billed per token.", primary: "Sign in", keyLink: "or paste an API key" },
  { id: "opencode-go", title: "OpenCode Go", benefit: "One subscription price for OpenCode models.", primary: "Set API key" },
  { id: "opencode", title: "OpenCode Zen", benefit: "Pay per use — no subscription.", primary: "Set API key" },
  { id: "github-copilot", title: "GitHub Copilot", benefit: "Uses your existing Copilot subscription.", primary: "Sign in" },
];

/** First-run connect-a-model sheet: one row per provider. Actions deep-link into
 *  Settings → Accounts anchored on that provider's card (the sheet stays open
 *  behind Settings and auto-closes once a model connects). */
function ConnectModelSheet({ onClose, onProvider, onCustom }: {
  onClose: () => void;
  onProvider: (id: string, withKey: boolean, invoker: HTMLElement | null) => void;
  onCustom: (invoker: HTMLElement | null) => void;
}) {
  const downOnBackdrop = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  useEscapeClose(onClose);
  const onTab = (e: KeyboardEvent<HTMLDivElement>) => trapTab(e, dialogRef.current);
  return (
    <div className="connect-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}>
      <div className="connect-dialog" role="dialog" aria-modal="true" aria-label="Connect an AI model" ref={dialogRef} onKeyDown={onTab}>
        <button type="button" className="iconbtn connect-x" aria-label="Close" title="Close" onClick={onClose}>×</button>
        <h2>Connect an AI model</h2>
        <p className="connect-sub">Pick one. You can add more later in Settings → Models.</p>
        {CONNECT_PROVIDERS.map((p, i) => (
          <div className="connect-row" key={p.id}>
            <div className="connect-row-text">
              <div className="connect-row-title">{p.title}</div>
              <div className="connect-row-benefit">{p.benefit}</div>
            </div>
            <div className="connect-row-actions">
              <button type="button" className="sm primary" autoFocus={i === 0}
                onClick={(e) => onProvider(p.id, false, e.currentTarget)}>{p.primary}</button>
              {p.keyLink && <button type="button" className="connect-keylink"
                onClick={(e) => onProvider(p.id, true, e.currentTarget)}>{p.keyLink}</button>}
            </div>
          </div>
        ))}
        <div className="connect-row">
          <div className="connect-row-text">
            <div className="connect-row-title">Custom endpoint</div>
            <div className="connect-row-benefit">Run models on your own machine (LM Studio, Ollama).</div>
          </div>
          <div className="connect-row-actions">
            <button type="button" className="sm" onClick={(e) => onCustom(e.currentTarget)}>Add endpoint</button>
          </div>
        </div>
        <p className="connect-foot">Graphview picks the model automatically. You don't need to choose one to start.</p>
      </div>
    </div>
  );
}

type FlowInstance = ReturnType<typeof useReactFlow>;

/** Renders nothing; captures the RF instance (App sits outside ReactFlowProvider) so proposal pan/fit can use it. */
function FlowCapture({ target }: { target: { current: FlowInstance | null } }) {
  const inst = useReactFlow();
  useEffect(() => { target.current = inst; }, [inst, target]);
  return null;
}

/** Renders nothing; mounts the notifier only once the first full load is done (the first diff is a silent baseline). */
function Notifier({ snapshots, onOpen }: { snapshots: GraphSnapshot[]; onOpen: (key: string) => void }) {
  useNotifier(snapshots, onOpen);
  return null;
}

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [digestEvents, setDigestEvents] = useState<DigestEvent[] | null>(null);
  const [digestDismissed, setDigestDismissed] = useState(false);
  const [digestKey, setDigestKey] = useState("");
  const digestTracker = useRef<ReturnType<typeof createReturnDigestTracker> | null>(null);
  if (!digestTracker.current) digestTracker.current = createReturnDigestTracker({
    readLastActive: () => lsGet(LS_LAST_ACTIVE),
    writeLastActive: (value) => lsSet(LS_LAST_ACTIVE, value),
    isDismissed: (key) => lsGet(LS_DIGEST_DISMISSED) === key,
    request: async (since) => {
      const key = String(Date.parse(since));
      setDigestKey(key);
      setDigestDismissed(false);
      try { setDigestEvents((await api.digest(since)).events); }
      catch { setDigestEvents([]); }
    },
  });
  useEffect(() => {
    const checkReturn = () => {
      digestTracker.current?.check(Date.now(), document.visibilityState === "visible");
    };
    checkReturn();
    window.addEventListener("focus", checkReturn);
    window.addEventListener("pointerdown", checkReturn, { passive: true });
    window.addEventListener("keydown", checkReturn);
    document.addEventListener("visibilitychange", checkReturn);
    return () => {
      window.removeEventListener("focus", checkReturn);
      window.removeEventListener("pointerdown", checkReturn);
      window.removeEventListener("keydown", checkReturn);
      document.removeEventListener("visibilitychange", checkReturn);
    };
  }, []);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [current, setCurrent] = useState<Current | null>(null);
  /** The launch deep link is consumed by the first projects load; later loads keep the current selection. */
  const bootLinkRef = useRef<DeepLink | null>(bootLink);
  const initialViewRef = useRef<DeepLink | null>(bootLink);
  const historyViewRef = useRef<DeepLink | null>(null);
  const [historyReady, setHistoryReady] = useState(false);
  const [selectionSettledKey, setSelectionSettledKey] = useState<string | null>(null);
  const userViewNavigation = useRef(false);
  /** Identity of the New graph draft; null when not drafting. */
  const [draft, setDraft] = useState<{ projectId: string; n: number } | null>(null);
  const [query, setQuery] = useState("");
  const [graphsByProject, setGraphsByProject] = useState<Record<string, GraphSummary[] | undefined>>({});
  const [data, setData] = useState<GraphData | null>(null);
  const [live, setLive] = useState<LiveRunState | null>(null);
  /** SSE errored: live is stale, so polled summaries win until the next valid frame. */
  const [liveStale, setLiveStale] = useState(false);
  /** Bumped on window focus while stale to recreate a CLOSED EventSource (browsers never reopen one after an HTTP failure). */
  const [esRetry, setEsRetry] = useState(0);
  const [sel, setSel] = useState<Selection>({ type: "architect" });
  /** Right-panel tab; selection changes drive it, tab clicks only move this (the canvas selection stays). */
  const [panelTab, setPanelTab] = useState<PanelTab>("chat");
  // The graph a ref set belongs to travels with it, so a debounced write can never save graph A's ids under graph B's key.
  const [{ key: refsKey, ids: referencedIds }, setRefsState] = useState<{ key: string | null; ids: string[] }>({ key: null, ids: [] });
  const toggleRef = (id: string) => {
    // Belt-and-braces vs Canvas: proposed-only ids are filtered from chips/canvas, so never strand them in referencedIds.
    if (!data?.graph.nodes.some((n) => n.id === id)) return;
    setRefsState((prev) => ({ ...prev, ids: prev.ids.includes(id) ? prev.ids.filter((x) => x !== id) : [...prev.ids, id] }));
  };
  const setRefs = useCallback((ids: string[]) => setRefsState((prev) => ({ ...prev, ids })), []);
  const [error, setError] = useState("");
  /** Persistent graph-detail load failure (Retry-able empty state); unlike `error` it does not auto-expire. */
  const [loadError, setLoadError] = useState("");
  /** Graph-detail fetch still pending after 8s. */
  const [loadStalled, setLoadStalled] = useState(false);
  /** Bumped by Retry / same-row re-click to re-run the graph loader effect. */
  const [graphLoadRetry, setGraphLoadRetry] = useState(0);
  const [offline, setOffline] = useState(() => typeof navigator !== "undefined" && !navigator.onLine);
  /** Per-project graph-list load failures (cleared on the next successful list). */
  const [graphsError, setGraphsError] = useState<Record<string, string>>({});
  const [projectsError, setProjectsError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<SettingsTab>("models");
  const [settingsInvoker, setSettingsInvoker] = useState<HTMLElement | null>(null);
  const [settingsScrollTo, setSettingsScrollTo] = useState<string | null>(null);
  const openSettings = (tab: SettingsTab = "models", invoker: HTMLElement | null = null, scrollToId?: string | null) => {
    setSettingsTab(tab); setSettingsInvoker(invoker); setSettingsFocusAccount(null); setSettingsScrollTo(scrollToId ?? null); setSettingsOpen(true);
  };
  // First-run connect-a-model sheet. It stays open behind Settings; row actions
  // deep-link to the provider card (`key` pre-opens its API-key form).
  const [connectOpen, setConnectOpen] = useState(false);
  const connectInvoker = useRef<HTMLElement | null>(null);
  const [settingsFocusAccount, setSettingsFocusAccount] = useState<{ id: string; key?: boolean } | null>(null);
  const focusGoalOrInvoker = useCallback(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe your goal"]');
    const target = ta ?? connectInvoker.current;
    if (target && document.contains(target)) target.focus({ preventScroll: true });
  }, []);
  const openConnect = (invoker: HTMLElement | null) => { connectInvoker.current = invoker; setConnectOpen(true); };
  const closeConnect = () => { setConnectOpen(false); if (!settingsOpen) focusGoalOrInvoker(); };
  const openProviderFromSheet = (id: string, withKey: boolean, invoker: HTMLElement | null) => {
    openSettings("models", invoker);
    setSettingsFocusAccount({ id, key: withKey }); // after the clear in openSettings (same batch, later wins)
  };
  const closeSettings = () => {
    setSettingsOpen(false);
    // Sheet auto-close focus return when the connection finished inside Settings.
    if (connectOpen && models.length > 0) focusGoalOrInvoker();
  };
  // Run-button no-model popover: Run stays clickable and explains itself (no disabled title).
  const [runHintOpen, setRunHintOpen] = useState(false);
  /** Header Stop two-click arm ("Stop run? Completed nodes are kept"); auto-disarms after 3 s / when not running. */
  const [stopArmed, setStopArmed] = useState(false);
  // Start-from base picker: a branch or PR head instead of the project's current HEAD.
  const [basePopOpen, setBasePopOpen] = useState(false);
  const [baseBranch, setBaseBranch] = useState("");
  const [basePr, setBasePr] = useState("");
  const [basePending, setBasePending] = useState(false);
  const runBtnRef = useRef<HTMLButtonElement>(null);
  const runWrapRef = useRef<HTMLSpanElement>(null);
  /** Sidebar registers its delayed-finish requester here; the header Finish… button reuses that 5s undo toast. */
  const sidebarFinishRef = useRef<((req: { projectId: string; name: string; title: string }) => void) | null>(null);
  useEffect(() => {
    if (!runHintOpen) return;
    const onDown = (e: Event) => { if (!runWrapRef.current?.contains(e.target as Node)) setRunHintOpen(false); };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") { setRunHintOpen(false); runBtnRef.current?.focus({ preventScroll: true }); }
    };
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { window.removeEventListener("pointerdown", onDown); window.removeEventListener("keydown", onKey); };
  }, [runHintOpen]);
  // Single no-model source for the whole app: the (cached) models list, once loaded.
  const { models, loading: modelsLoading, error: modelsError } = useModels();
  // A failed models fetch is not "no model" (panels show a models error note instead of falling back silently).
  const noModel = !modelsLoading && !modelsError && models.length === 0;
  // Sheet auto-close: a model connected (possibly inside Settings over the sheet).
  useEffect(() => {
    if (!connectOpen || models.length === 0 || noModel) return;
    setConnectOpen(false);
    if (!settingsOpen) focusGoalOrInvoker(); // still in Settings: closeSettings returns focus instead
  }, [connectOpen, models.length, noModel, settingsOpen, focusGoalOrInvoker]);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** F1 fleet "needs you" inbox (all projects), polled like the sidebar lists. */
  const [fleetOpen, setFleetOpen] = useState(false);
  const [fleetItems, setFleetItems] = useState<FleetItem[] | null>(null);
  const fleetSeq = useRef(0);
  const refreshFleet = useCallback(async () => {
    const seq = ++fleetSeq.current;
    try {
      const items = (await api.inbox()).items;
      if (seq === fleetSeq.current) setFleetItems(items); // drop stale overlapping responses
    } catch { /* keep last items/count */ }
  }, []);
  /** Missing-project banner dismissed for this session only (not persisted). */
  const [missingDismissed, setMissingDismissed] = useState(false);
  /** Bumped by the header crumb to ask the Sidebar to open its Projects popover. */
  const [openProjectsNonce, setOpenProjectsNonce] = useState(0);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  /** Template preselected for the next New-graph draft (Library "Use template"); cleared by every plain startDraft. */
  const [draftTemplate, setDraftTemplate] = useState<string | null>(null);
  /** `<projectId>/<name>` of the sample graph opened via the landing button this session. */
  const [sampleSession, setSampleSession] = useState<string | null>(null);
  const [sampleBusy, setSampleBusy] = useState(false);
  /** Canvas view when a proposal is pending. */
  const [canvasMode, setCanvasMode] = useState<CanvasMode>("current");
  /** Text outline instead of the canvas (graphview:outline pref, ⌘O). */
  const [outlineOpen, setOutlineOpenState] = useState(() => lsGet(LS_OUTLINE) === "on");
  const setOutlineOpen = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    setOutlineOpenState((prev) => {
      const next = typeof v === "function" ? v(prev) : v;
      lsSet(LS_OUTLINE, next ? "on" : "off");
      return next;
    });
  }, []);
  const [seenProposalKey, setSeenProposalKey] = useState<string | null>(null);
  /** RF instance captured inside ReactFlowProvider (FlowCapture); null until the canvas mounts. */
  const flowRef = useRef<FlowInstance | null>(null);
  /** Canvas's minimap/loop-aware fit padding (kept current by Canvas); fallback only until it first renders. */
  const fitPaddingRef = useRef<FitPadding>(0.12);
  /** Node to pan to on entering Proposed mode (warning jump); cleared once panned. */
  const pendingPanRef = useRef<string | null>(null);
  const prevCanvasModeRef = useRef<CanvasMode>("current");
  const panToNode = (id: string): boolean => {
    const inst = flowRef.current;
    const n = inst?.getNode(id);
    if (!inst || !n) return false;
    pendingPanRef.current = null;
    inst.setCenter(n.position.x + NODE_W / 2, n.position.y + (n.measured?.height ?? 56) / 2, { zoom: inst.getZoom(), duration: 0 });
    return true;
  };
  const isMobile = useIsMobile();
  /** Phone only: the sidebar drawer, and which half (canvas / panel) fills the screen. */
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [phoneView, setPhoneView] = useState<PhoneView>("canvas");
  // Phone: edge-swipe right from the left 24px zone opens the drawer (when closed).
  useEffect(() => {
    if (!isMobile || drawerOpen || settingsOpen) return;
    let startX: number | null = null;
    const start = (e: TouchEvent) => { const x = e.touches[0]?.clientX; if (x !== undefined && x < 24) startX = x; };
    const end = (e: TouchEvent) => {
      const x = e.changedTouches[0]?.clientX;
      if (startX !== null && x !== undefined && x - startX > 60) setDrawerOpen(true);
      startX = null;
    };
    window.addEventListener("touchstart", start, { passive: true });
    window.addEventListener("touchend", end, { passive: true });
    return () => { window.removeEventListener("touchstart", start); window.removeEventListener("touchend", end); };
  }, [isMobile, drawerOpen, settingsOpen]);
  // No stored collapsed state: start collapsed at <=1100px when the sidebar was never
  // sized (first visit), else keep the <900px rule. A stored collapsed state always wins.
  const [collapsed, setCollapsed] = useState(() => {
    const saved = lsGet(LS_SIDEBAR);
    if (saved === "1" || saved === "0") return saved === "1";
    if (typeof window === "undefined") return false;
    if (lsGet(LS_SB_W) === null && window.innerWidth <= 1100) return true;
    return window.innerWidth < 900;
  });
  // Persist only an explicit toggle, never the mount-time default above.
  const collapsedTouched = useRef(false);
  const toggleCollapsed = useCallback(() => {
    collapsedTouched.current = true;
    setCollapsed((c) => !c);
  }, []);
  // Canvas view prefs (local, like theme): minimap auto|on|off (default auto),
  // edge labels on|off (default on). Settings writes go through these setters.
  const [minimapPref, setMinimapState] = useState<MinimapPref>(() => {
    const v = lsGet(LS_MINIMAP);
    return v === "on" || v === "off" ? v : "auto";
  });
  const setMinimapPref = (v: MinimapPref) => { setMinimapState(v); lsSet(LS_MINIMAP, v); };
  const [edgeLabelPref, setEdgeLabelState] = useState<OnOff>(() => (lsGet(LS_EDGE_LABELS) === "off" ? "off" : "on"));
  const setEdgeLabelPref = (v: OnOff) => { setEdgeLabelState(v); lsSet(LS_EDGE_LABELS, v); };
  // Expanded sidebar width (--sb-w on .sb-wrap), mirroring Workspace's right-panel preference.
  const clampSb = (w: number) => Math.round(Math.max(SB_MIN, Math.min(SB_MAX, w)));
  const [sbPref, setSbPref] = useState(() => {
    const n = Number(lsGet(LS_SB_W));
    return Number.isFinite(n) && n > 0 ? n : SB_DEFAULT;
  });
  const [sbResizing, setSbResizing] = useState(false);
  const sbDrag = useRef<{ x: number; w: number } | null>(null);
  const sbWidth = clampSb(sbPref);
  // Persist only after a user resize, so "no stored sidebar-w" stays true on later
  // first visits until the user actually sizes the sidebar (mount default alone must not).
  const sbTouched = useRef(false);
  useEffect(() => { if (!sbResizing && sbTouched.current) lsSet(LS_SB_W, String(sbPref)); }, [sbPref, sbResizing]);
  const sbDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    sbDrag.current = { x: e.clientX, w: sbWidth };
    setSbResizing(true);
  };
  const sbMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = sbDrag.current;
    if (d) { sbTouched.current = true; setSbPref(clampSb(d.w + e.clientX - d.x)); }
  };
  const sbUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!sbDrag.current) return;
    sbDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setSbResizing(false);
  };
  const sbKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowRight") { e.preventDefault(); sbTouched.current = true; setSbPref(clampSb(sbWidth + step)); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); sbTouched.current = true; setSbPref(clampSb(sbWidth - step)); }
  };
  // Single polite live region for screen-reader announcements (deduped within 1s below).
  // An optional action also shows a dismissible toast with a button (delete Undo); other callers are unaffected.
  const [announcement, setAnnouncement] = useState("");
  const announceRef = useRef({ text: "", time: 0, seq: 0 });
  const [toast, setToast] = useState<{ msg: string; action: { label: string; run: () => void | Promise<void> } } | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = null;
    setToast(null);
  }, []);
  useEffect(() => () => { if (toastTimerRef.current) clearTimeout(toastTimerRef.current); }, []);
  const announce = useCallback((msg: string, action?: { label: string; run: () => void | Promise<void> }) => {
    if (action) {
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      setToast({ msg, action });
      toastTimerRef.current = setTimeout(() => setToast(null), 10_000);
    }
    const now = Date.now();
    const last = announceRef.current;
    if (msg === last.text && now - last.time < 1000) return;
    last.text = msg; last.time = now;
    const seq = ++last.seq;
    setAnnouncement("");
    if (typeof requestAnimationFrame === "function")
      requestAnimationFrame(() => { if (announceRef.current.seq === seq) setAnnouncement(msg); });
    else setAnnouncement(msg);
  }, []);
  const openedGraphRef = useRef<string | null>(null);
  const prevRunRef = useRef<{ key: string | null; status: string | null }>({ key: null, status: null });
  const prevSearchCountRef = useRef<number | null>(null);
  const [notifyOn, setNotifyOn] = useState(() => getNotifyPrefs().enabled);
  const [notifyPerm, setNotifyPerm] = useState<NotifyPermission>(() => notifyPermission());
  const [notifyHint, setNotifyHint] = useState("");

  const projectId = current?.projectId ?? null;
  const name = current?.name ?? null;
  const client = useMemo(() => (projectId ? projectApi(projectId) : null), [projectId]);
  const curKey = projectId && name ? `${projectId}/${name}` : null;
  const curKeyRef = useRef(curKey);
  curKeyRef.current = curKey;
  const dataRef = useRef(data);
  dataRef.current = data;
  const loadErrorRef = useRef(loadError);
  loadErrorRef.current = loadError;
  /** Previous graph kept for stale-while-error: if a switch fails to load, revert to it instead of blanking. */
  const prevSnapshotRef = useRef<{ key: string; projectId: string; name: string; data: GraphData; live: LiveRunState | null } | null>(null);
  /** Consecutive successful lists missing the open graph (zombie guard), keyed by graph. */
  const zombieMisses = useRef<{ key: string | null; count: number; list: GraphSummary[] | undefined }>({ key: null, count: 0, list: undefined });
  const notifyActive = notifyOn && notifyPerm === "granted";
  const notifyActiveRef = useRef(notifyActive);
  notifyActiveRef.current = notifyActive;
  const projectsLastFetch = useRef(0);
  /** Sequence token: bumped by each projects fetch and each optimistic add/remove; a fetch applies only if unchanged since it started. */
  const projectsSeq = useRef(0);
  const liveStaleRef = useRef(liveStale);
  liveStaleRef.current = liveStale;

  // Projects + restore the last selection. Also the sidebar Retry path (loadProjects).
  const loadProjects = useCallback(async () => {
    projectsLastFetch.current = Date.now();
    try {
      const list = await api.projects();
      setProjectsError("");
      setProjects(list);
      const saved = lsJson<Current | null>(LS_CURRENT, null);
      // A launch deep link wins over the last-opened graph; it is consumed once, so Retry keeps the selection.
      const link = bootLinkRef.current;
      bootLinkRef.current = null;
      const wantProject = link?.project ?? saved?.projectId;
      const savedProject = wantProject ? list.find((p) => p.id === wantProject && !p.missing) : undefined;
      const pick = savedProject ?? list.find((p) => p.isDefault && !p.missing) ?? list.find((p) => !p.missing) ?? list[0];
      // A graphless launch link (e.g. the /p/<project> URL this app writes when no graph
      // is open) must not discard the saved graph of that same project on reload.
      const restoreName = link?.graph ?? (saved && saved.projectId === wantProject && typeof saved.name === "string" ? saved.name : null);
      // A saved graph that no longer exists is handled by the 404 path of the graph loader.
      if (pick) setCurrent((cur) => (cur && list.some((p) => p.id === cur.projectId) ? cur : { projectId: pick.id, name: savedProject || !wantProject ? restoreName : null }));
      else setError("no projects available");
      setProjectsLoaded(true);
    } catch (e) { const msg = humanError(e); setProjectsError(msg); setError(msg); }
  }, []);
  useEffect(() => { void loadProjects(); }, [loadProjects]);

  // Direct links and browser history restore a view after projects are known. Unknown projects fall back
  // to the normal project picker; graph and node misses are handled by the existing 404/selection guards.
  useEffect(() => {
    const onPopState = () => {
      const link = parseViewUrl(window.location.href);
      if (!link) return;
      userViewNavigation.current = false;
      const hasProject = !!link.project && projects.some((p) => p.id === link.project && !p.missing);
      const project = hasProject ? link.project : projects.find((p) => p.isDefault && !p.missing)?.id ?? projects.find((p) => !p.missing)?.id;
      if (!project) return;
      if (!hasProject) window.history.replaceState(null, "", serializeViewUrl({ project, graph: null, tab: "chat" }));
      const targetKey = project && link.project === project && link.graph ? `${project}/${link.graph}` : null;
      const sameGraph = targetKey === curKeyRef.current;
      setDraft(null);
      setCurrent({ projectId: project, name: link.project === project ? link.graph ?? null : null });
      if (!sameGraph) { setData(null); setLive(null); setLiveStale(false); setLoadError(""); }
      // Same graph already loaded: apply the popped selection now (validated against
      // the loaded data) and queue nothing, so a later data refresh cannot re-apply
      // it over a newer selection. Only queue the pop while its graph is still
      // loading; the restore effect consumes and clears it exactly once on arrival.
      const loaded = sameGraph && dataRef.current?.graph.name === link.graph ? dataRef.current : null;
      const validNode = loaded ? (link.node && (loaded.graph.nodes.some((n) => n.id === link.node) || loaded.proposal?.graph.nodes.some((n) => n.id === link.node)) ? link.node : null) : link.node;
      historyViewRef.current = loaded || !link.graph ? null : link;
      setSel(validNode ? { type: "node", id: validNode } : { type: "architect" });
      setPanelTab(link.tab ?? (validNode ? "node" : "chat"));
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, [projects]);

  useEffect(() => {
    if (!projectsLoaded || name && (!data || data.graph.name !== name)) return;
    if (initialViewRef.current?.project === projectId && initialViewRef.current.graph === name) return;
    if (curKey && selectionSettledKey !== curKey) return;
    if (sel.type === "node" && (!data || !data.graph.nodes.some((n) => n.id === sel.id)
      && !data.proposal?.graph.nodes.some((n) => n.id === sel.id))) return;
    if (!historyReady) {
      const url = serializeViewUrl({ project: projectId, graph: name, node: sel.type === "node" ? sel.id : null, tab: panelTab });
      try { window.history.replaceState(null, "", url); } catch { /* history unavailable */ }
      setHistoryReady(true);
      return;
    }
    const view = { project: projectId, graph: name, node: sel.type === "node" ? sel.id : null, tab: panelTab };
    if (userViewNavigation.current) {
      userViewNavigation.current = false;
      pushViewUrl(window.history, window.location, view);
    } else {
      const url = serializeViewUrl(view);
      if (`${window.location.pathname}${window.location.search}${window.location.hash}` !== url)
        window.history.replaceState(null, "", url);
    }
  }, [projectsLoaded, historyReady, projectId, name, data, sel, panelTab, curKey, selectionSettledKey]);

  // Header error strip is transient: auto-expire after 6s (persistent load failures live in loadError).
  useEffect(() => {
    if (!error) return;
    const t = window.setTimeout(() => setError(""), 6000);
    return () => window.clearTimeout(t);
  }, [error]);

  // Offline/online: banner + Run disabled while offline; on reconnect clear strips and retry a failed graph load.
  useEffect(() => {
    const on = () => {
      setOffline(false); setError("");
      if (loadErrorRef.current) { setLoadError(""); setGraphLoadRetry((c) => c + 1); }
    };
    const off = () => setOffline(true);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);

  useEffect(() => { if (current) lsSet(LS_CURRENT, JSON.stringify(current)); }, [current]);
  useEffect(() => { if (collapsedTouched.current) lsSet(LS_SIDEBAR, collapsed ? "1" : "0"); }, [collapsed]);

  // Global drop guard: a file dropped outside a composer must not navigate the tab.
  // This window bubble listener runs after the target handlers (composer dropzones
  // preventDefault and take the drop first), so attaching still works by construction.
  useEffect(() => {
    const pd = (e: DragEvent) => e.preventDefault();
    window.addEventListener("dragover", pd);
    window.addEventListener("drop", pd);
    return () => { window.removeEventListener("dragover", pd); window.removeEventListener("drop", pd); };
  }, []);

  // Ctrl/Cmd+B toggles the sidebar. Only contenteditable would give it another meaning (bold).
  // Skipped while the settings modal is open (⌘K/⌘1-9 already guard on it).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "b") return;
      if (settingsOpen) return;
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable) return;
      e.preventDefault();
      toggleCollapsed();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, toggleCollapsed]);

  // Browser permission can change behind our back.
  useEffect(() => {
    const sync = () => setNotifyPerm(notifyPermission());
    window.addEventListener("focus", sync);
    return () => window.removeEventListener("focus", sync);
  }, []);

  const graphRequests = useRef(new Map<string, symbol>());
  const refreshProjectGraphs = useCallback(async (id: string) => {
    const request = Symbol();
    graphRequests.current.set(id, request);
    try {
      const list = await projectApi(id).graphs();
      if (graphRequests.current.get(id) === request) {
        setGraphsByProject((m) => ({ ...m, [id]: list }));
        setGraphsError((m) => { if (!m[id]) return m; const n = { ...m }; delete n[id]; return n; });
      }
    } catch (e) {
      // Keep the previous list; surface the failure (sidebar Retry) until a later poll succeeds.
      if (graphRequests.current.get(id) === request) setGraphsError((m) => ({ ...m, [id]: humanError(e) }));
    }
  }, []);

  // Re-fetch projects so externally moved/added folders appear; failures keep the previous list.
  // A response is dropped if an optimistic add/remove (or a newer fetch) bumped the sequence while it was in flight.
  const refreshProjects = useCallback(async (force = false) => {
    const now = Date.now();
    if (!force && now - projectsLastFetch.current < 4000) return;
    projectsLastFetch.current = now;
    const seq = ++projectsSeq.current;
    try {
      const list = await api.projects();
      if (seq !== projectsSeq.current) return;
      setProjectsError("");
      setProjects(list);
      setProjectsLoaded(true);
    } catch (e) { /* keep the previous list; the next poll/focus retries */ setProjectsError(humanError(e)); }
  }, []);

  const refresh = useCallback(async () => {
    if (!name || !client) return;
    const key = curKeyRef.current;
    try {
      const d = await client.graph(name);
      if (key === curKeyRef.current) { setData(d); setLoadError(""); }
    }
    catch (e) {
      if (key !== curKeyRef.current) return;
      const msg = humanError(e);
      setError(msg);
      if (!dataRef.current) setLoadError(msg);
    }
  }, [client, name]);

  // The sidebar is one flat list across every project, so all of them are polled.
  const available = projects.filter((p) => !p.missing);
  const pollKey = available.map((p) => p.id).join("|");
  useEffect(() => {
    if (!pollKey) return;
    const ids = pollKey.split("|");
    let last = 0;
    const poll = () => {
      const now = Date.now();
      if (document.visibilityState === "hidden" && (!notifyActiveRef.current || now - last < HIDDEN_POLL_MS - 500)) return;
      last = now;
      void refreshProjects();
      ids.forEach((id) => void refreshProjectGraphs(id));
      // Dead SSE never restocks `live`; reload the open graph so data.live (see effLive) stays fresh.
      if (liveStaleRef.current) void refresh();
    };
    poll();
    const timer = setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", poll); };
  }, [pollKey, refreshProjectGraphs, refreshProjects, refresh]);

  // Fleet aggregation is expensive (disk reads per project/graph): fetch it only while the
  // dialog is open. Closed, the badge falls back to the sidebar needYou sums (polled above).
  useEffect(() => {
    if (!projectsLoaded || !fleetOpen) return;
    const poll = () => { if (document.visibilityState !== "hidden") void refreshFleet(); };
    poll();
    const timer = setInterval(poll, 5000);
    return () => clearInterval(timer);
  }, [projectsLoaded, fleetOpen, refreshFleet]);

  // A missing folder (or a project removed in another tab) leaves the poll key, so its
  // graph list is never refreshed again: drop it, or its last needYou/failed counts stay
  // lit in the tab title and rail alert forever. Deleting the request token also drops
  // any response still in flight for that project.
  useEffect(() => {
    const keep = new Set(pollKey ? pollKey.split("|") : []);
    setGraphsByProject((m) => {
      const next = pruneProjectLists(m, keep);
      if (next !== m) for (const id of Object.keys(m)) if (!keep.has(id)) graphRequests.current.delete(id);
      return next;
    });
  }, [pollKey]);

  // A folder moved/added while away shows up on return, even when no project poll is running.
  // stale SSE: also recreate the (CLOSED) EventSource — one attempt per focus, no loop.
  useEffect(() => {
    const onFocus = () => {
      void refreshProjects();
      if (liveStaleRef.current) setEsRetry((c) => c + 1);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [refreshProjects]);

  // No graph open in the active project: open the first one (never while drafting a new graph).
  const activeGraphs = projectId ? graphsByProject[projectId] : undefined;
  const hasAnyGraph = Object.values(graphsByProject).some((l) => !!l?.length);
  useEffect(() => {
    if (draft || !projectId || name || !activeGraphs?.length) return;
    setCurrent({ projectId, name: activeGraphs[0]!.name });
  }, [draft, projectId, name, activeGraphs]);

  // Zombie graph: the OPEN graph was deleted externally. Only a successfully loaded list
  // (activeGraphs !== undefined) can eject it, only once its data actually loaded, and only
  // after two consecutive successful lists miss it (a just-created graph's first poll can
  // legitimately still carry the pre-create list). Reset like graphDeleted: empty state,
  // selection back to Architect, node panel closed via the chat tab.
  useEffect(() => {
    if (draft || !projectId || !name || !activeGraphs) return;
    const key = `${projectId}/${name}`;
    if (zombieMisses.current.key !== key) zombieMisses.current = { key, count: 0, list: undefined };
    if (zombieMisses.current.list === activeGraphs) return; // same list already counted
    zombieMisses.current.list = activeGraphs;
    if (activeGraphs.some((g) => g.name === name)) { zombieMisses.current.count = 0; return; }
    if (!data || data.graph.name !== name) return;
    zombieMisses.current.count++;
    if (zombieMisses.current.count < 2) return;
    zombieMisses.current.count = 0;
    setCurrent({ projectId, name: null });
    setData(null); setLive(null); setLiveStale(false);
    setSel({ type: "architect" }); setPanelTab("chat"); setLoadError("");
  }, [draft, projectId, name, activeGraphs, data]);

  useEffect(() => {
    if (!name || !client) return;
    const ctl = new AbortController();
    const failingKey = projectId ? `${projectId}/${name}` : null;
    // Reloading the snapshot's own graph (e.g. reverting to it): the snapshot is spent.
    if (prevSnapshotRef.current && prevSnapshotRef.current.key === failingKey) prevSnapshotRef.current = null;
    const snap = prevSnapshotRef.current;
    setLive(null);
    setLiveStale(false);
    setLoadStalled(false);
    const stall = window.setTimeout(() => setLoadStalled(true), 8000);
    client.graph(name, ctl.signal).then((d) => {
      window.clearTimeout(stall);
      setLoadStalled(false);
      setLoadError("");
      prevSnapshotRef.current = null;
      setData(d);
    }).catch((e) => {
      window.clearTimeout(stall);
      setLoadStalled(false);
      if (ctl.signal.aborted) return;
      if (e instanceof ApiError && e.status === 404 && projectId) {
        // Deleted elsewhere: drop it from the (possibly stale) list so the first-graph effect cannot reopen it,
        // and blank like graphDeleted (no zombie canvas/panel for a graph that no longer exists).
        setGraphsByProject((m) => ({ ...m, [projectId]: m[projectId]?.filter((g) => g.name !== name) }));
        initialViewRef.current = null;
        historyViewRef.current = null;
        window.history.replaceState(null, "", serializeViewUrl({ project: projectId, graph: null, tab: "chat" }));
        setCurrent({ projectId, name: null });
        setData(null); setLive(null); setSel({ type: "architect" }); setPanelTab("chat"); setLoadError("");
        void refreshProjectGraphs(projectId);
      } else {
        const msg = e instanceof ApiError ? humanError(e)
          : isNetworkError(e) ? "Couldn't load — the server may be restarting. Retry." : humanError(e);
        setLoadError(msg); setError(msg);
        // Stale-while-error: retain the previous graph instead of blanking (only when one was loaded).
        // Reverting `current` keeps sidebar and canvas in agreement; re-clicking the failed row retries it.
        if (snap && snap.key !== failingKey) {
          prevSnapshotRef.current = null;
          setData(snap.data); setLive(snap.live);
          setCurrent({ projectId: snap.projectId, name: snap.name });
        }
      }
    });
    return () => { ctl.abort(); window.clearTimeout(stall); };
  }, [client, name, projectId, refreshProjectGraphs, graphLoadRetry]);

  useEffect(() => {
    // Subscribe even for draft graphs (data.live null): gating on existing live state
    // misses the very first run transition (no stream -> no event -> never subscribes).
    if (!name || !client || !data) return;
    return subscribeRunStream(client.runStream(name), {
      refresh: () => void refresh(),
      onState: (frame) => {
        try {
          setLive(JSON.parse(frame) as LiveRunState | null);
          setLiveStale(false);
        } catch { /* malformed frame: ignore, keep previous live */ }
      },
      onStale: () => setLiveStale(true),
    });
  }, [client, name, Boolean(data), esRetry, refresh]);

  // Referenced ids belong to one graph: restore this graph's saved set on switch
  // (pruned to its nodes by the effect below), persist changes debounced, empty clears.
  // The graph key is stored with the ids, so a pending write always targets the graph it came from.
  const refsRestoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!curKey) {
      if (refsRestoredFor.current !== null) { refsRestoredFor.current = null; setRefsState({ key: null, ids: [] }); }
      return;
    }
    if (refsRestoredFor.current === curKey) return;
    refsRestoredFor.current = curKey;
    setRefsState({ key: curKey, ids: lsDraftJson(draftKey("refs", curKey), [] as string[],
      (v): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string")) });
  }, [curKey]);
  const refsPersist = useRef<DraftPersist | null>(null);
  if (!refsPersist.current) refsPersist.current = createDraftPersist(lsSet);
  useEffect(() => {
    if (!refsKey) return;
    if (!referencedIds.length) { refsPersist.current!.cancel(); lsDraftRemove(draftKey("refs", refsKey)); return; }
    const payload = JSON.stringify(referencedIds);
    if (payload.length > DRAFT_CAP) { refsPersist.current!.cancel(); return; } // skip persist: oversized drafts stay out of localStorage
    refsPersist.current!.schedule(draftKey("refs", refsKey), payload);
  }, [refsKey, referencedIds]);
  // Switching graphs or leaving the page inside the debounce window writes the pending refs instead of dropping them.
  useEffect(() => () => refsPersist.current!.flush(), [refsKey]);
  // Selected node per graph: explicit URL state wins over the saved selection. Same restored-for guard as above.
  const selRestoredFor = useRef<string | null>(null);
  useEffect(() => {
    if (!curKey) { selRestoredFor.current = null; setSelectionSettledKey(null); return; }
    if (!data || !name || data.graph.name !== name) return;
    const historyView = historyViewRef.current;
    if (historyView?.project === projectId && historyView.graph === name) {
      const validNode = historyView.node && (data.graph.nodes.some((n) => n.id === historyView.node) || data.proposal?.graph.nodes.some((n) => n.id === historyView.node));
      setSel(validNode ? { type: "node", id: historyView.node! } : { type: "architect" });
      setPanelTab(historyView.tab ?? (validNode ? "node" : "chat"));
      historyViewRef.current = null;
      selRestoredFor.current = curKey;
      setSelectionSettledKey(curKey);
      return;
    }
    if (selRestoredFor.current === curKey) return;
    selRestoredFor.current = curKey;
    setSelectionSettledKey(curKey);
    const launch = initialViewRef.current;
    if (launch?.project === projectId && launch.graph === name) {
      const validNode = launch.node && (data.graph.nodes.some((n) => n.id === launch.node) || data.proposal?.graph.nodes.some((n) => n.id === launch.node));
      setSel(validNode ? { type: "node", id: launch.node! } : { type: "architect" });
      setPanelTab(launch.tab ?? (validNode ? "node" : "chat"));
      initialViewRef.current = null;
      setHistoryReady(true);
      return;
    }
    const saved = lsDraftJson(draftKey("selected", curKey), null as { id: string } | null,
      (v): v is { id: string } => typeof v === "object" && v !== null && typeof (v as { id?: unknown }).id === "string");
    if (saved && data.graph.nodes.some((n) => n.id === saved.id)) {
      setSel({ type: "node", id: saved.id });
      setPanelTab("node");
    }
  }, [curKey, data, name]);
  useEffect(() => {
    if (!curKey || selRestoredFor.current !== curKey || !data || !name || data.graph.name !== name) return;
    if (sel.type === "node" && data.graph.nodes.some((n) => n.id === sel.id))
      lsSet(draftKey("selected", curKey), JSON.stringify({ id: sel.id }));
    else if (sel.type === "architect") lsDraftRemove(draftKey("selected", curKey));
  }, [curKey, data, name, sel]);
  useEffect(() => {
    if (!data) return;
    // A proposal-added node is not in the current graph: keep the selection so the proposed-mode
    // panel routing below can open ProposalDiff for it. Fall back only when it is in neither graph.
    if (sel.type === "node" && !data.graph.nodes.some((n) => n.id === sel.id)
      && !data.proposal?.graph.nodes.some((n) => n.id === sel.id)) { setSel({ type: "architect" }); setPanelTab("chat"); }
    setRefsState((prev) => {
      const next = prev.ids.filter((id) => data.graph.nodes.some((n) => n.id === id));
      return next.length === prev.ids.length ? prev : { ...prev, ids: next };
    });
  }, [data, sel]);

  const select = (s: Selection) => {
    historyViewRef.current = null; // a user pick supersedes any queued pop view
    userViewNavigation.current = true;
    setSel(s);
    setPanelTab(s.type === "node" ? "node" : "chat");
    setPhoneView((v) => phoneViewAfterSelect(v, s.type === "node"));
    if (s.type === "node") {
      const n = data?.graph.nodes.find((x) => x.id === s.id) ?? data?.proposal?.graph.nodes.find((x) => x.id === s.id);
      announce(n ? `${n.title} selected` : "Node selected");
    }
  };

  // Canvas keyboard: RF nodes are DOM-focusable (tabIndex=0 by default), but RF's own
  // key handler only selects internally / nudges a selected draggable node. Bridge to
  // App selection here: Enter/Space on a focused node selects it; arrows that RF did
  // not consume (it preventDefaults when nudging) move focus to the nearest node that way.
  const selectRef = useRef(select);
  selectRef.current = select;
  const selRef = useRef(sel);
  selRef.current = sel;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || settingsOpen || paletteOpen || libraryOpen || shortcutsOpen || connectOpen) return;
      const t = e.target as HTMLElement | null;
      // Esc with a node selected (and not typing): back to the Architect.
      if (e.key === "Escape") {
        // An open menu/popover owns Escape first, even when its listener registered later.
        if (e.defaultPrevented || escapeHeld() || selRef.current.type !== "node") return;
        if (t?.isContentEditable || t?.closest?.("input, textarea, select")) return;
        e.preventDefault();
        selectRef.current({ type: "architect" });
        return;
      }
      const nodeEl = t?.closest?.(".react-flow__node") as HTMLElement | null;
      if (!nodeEl || t?.closest("input, textarea, select, button, [contenteditable]")) return;
      const id = nodeEl.dataset.id;
      if (!id) return;
      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); selectRef.current({ type: "node", id }); return; }
      if (!e.key.startsWith("Arrow") || e.defaultPrevented) return;
      const cur = nodeEl.getBoundingClientRect();
      const cx = cur.left + cur.width / 2, cy = cur.top + cur.height / 2;
      const dir = e.key === "ArrowRight" ? [1, 0] : e.key === "ArrowLeft" ? [-1, 0] : e.key === "ArrowDown" ? [0, 1] : [0, -1];
      let best: HTMLElement | null = null, bestScore = Infinity;
      for (const el of document.querySelectorAll<HTMLElement>(".react-flow__node")) {
        if (el === nodeEl) continue;
        const r = el.getBoundingClientRect();
        const dx = r.left + r.width / 2 - cx, dy = r.top + r.height / 2 - cy;
        const primary = dx * dir[0]! + dy * dir[1]!;
        if (primary <= 4) continue;
        const score = primary + Math.abs(dx * dir[1]! - dy * dir[0]!) * 2;
        if (score < bestScore) { bestScore = score; best = el; }
      }
      if (best) { e.preventDefault(); best.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, paletteOpen, libraryOpen, shortcutsOpen, connectOpen]);
  const applyReset = useCallback((r: ReturnType<typeof startDraftState>["reset"]) => {
    setData(r.data); setLive(r.live); setLiveStale(false); setSel(r.selection); setError(r.error); setLoadError("");
    setCanvasMode(r.canvasMode); setSeenProposalKey(r.seenProposalKey);
    setPanelTab(r.selection.type === "node" ? "node" : "chat");
  }, []);
  const openGraph = (pid: string, graphName: string | null) => {
    historyViewRef.current = null; // a user navigation supersedes any queued pop view
    setDraft(null);
    setDrawerOpen(false);
    setPhoneView("canvas");
    const next = openGraphState(current, pid, graphName);
    if (next.current?.projectId !== current?.projectId || next.current?.name !== current?.name)
      userViewNavigation.current = true;
    if (next.reset) {
      // Stash the loaded graph so a failed switch can retain it (stale-while-error in the loader).
      if (data && curKey && projectId && name && data.graph.name === name)
        prevSnapshotRef.current = { key: curKey, projectId, name, data, live };
      setCurrent(next.current);
      applyReset(next.reset);
    } else if (loadError) {
      // Re-clicking the already-open (failed) graph's row retries its load, error cleared first.
      setCurrent(next.current);
      setError(""); setLoadError("");
      setGraphLoadRetry((c) => c + 1);
    }
  };
  /** Graph open before the current draft started (Esc in the draft returns to it). */
  const draftReturnRef = useRef<{ projectId: string; name: string } | null>(null);
  const startDraft = useCallback((pid: string) => {
    setDraftTemplate(null);
    if (!draft && current?.name) draftReturnRef.current = { projectId: current.projectId, name: current.name };
    const next = startDraftState(current, draft, pid);
    setDraft(next.draft);
    prevSnapshotRef.current = null;
    setCurrent(next.current);
    applyReset(next.reset);
  }, [current, draft, applyReset]);
  /** Library "Use template": start a draft in that project with the template preselected
   *  (set after startDraft, whose template clear is batched away by this later set). */
  const useLibraryTemplate = (pid: string, templateName: string) => {
    setLibraryOpen(false);
    setDrawerOpen(false);
    startDraft(pid);
    setDraftTemplate(templateName);
  };

  // Ctrl/Cmd+N drafts a new graph in the current (else first usable) project, like the
  // sidebar New button's draft path. Same guard shape as Ctrl/Cmd+B above: contenteditable
  // keeps its meaning, everything else (inputs included) is handled; preventDefault only
  // when a project actually resolves, so the browser shortcut survives otherwise.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "n") return;
      if (settingsOpen) return;
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable) return;
      const pid = projectId ?? projects.find((p) => !p.missing)?.id;
      if (!pid) return;
      e.preventDefault();
      setDrawerOpen(false);
      startDraft(pid);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [projectId, projects, startDraft, settingsOpen]);

  // Esc in the New-graph draft returns to the graph open before drafting (else the
  // draft project's first graph, else the empty state). A composer Esc that blurred
  // (preventDefault) wins first; a second Esc leaves the draft.
  useEffect(() => {
    if (!draft) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || settingsOpen || paletteOpen || libraryOpen || shortcutsOpen || connectOpen) return;
      e.preventDefault();
      const back = draftReturnRef.current;
      if (back) openGraph(back.projectId, back.name);
      else {
        const first = graphsByProject[draft.projectId]?.[0];
        if (first) openGraph(draft.projectId, first.name);
        else setDraft(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft, settingsOpen, paletteOpen, libraryOpen, shortcutsOpen, connectOpen, graphsByProject]);
  const projectAdded = (p: ProjectSummary) => {
    projectsSeq.current++;
    setProjects((l) => (l.some((x) => x.id === p.id) ? l : [...l, p]));
  };
  const projectRemoved = (id: string) => {
    projectsSeq.current++;
    const rest = projects.filter((p) => p.id !== id);
    setProjects(rest);
    graphRequests.current.delete(id);
    setGraphsByProject((m) => { const { [id]: _gone, ...others } = m; return others; });
    if (draft?.projectId === id) setDraft(null);
    if (id === projectId) {
      const next = rest.find((p) => p.isDefault) ?? rest[0];
      if (next) openGraph(next.id, null); else setCurrent(null);
    }
  };
  const graphCreated = (pid: string, graphName: string) => {
    openGraph(pid, graphName);
    void refreshProjectGraphs(pid);
  };
  /** "See a sample graph": the server writes the built-in sample (no model needed), then open it. */
  const createSample = async () => {
    if (!projectId || sampleBusy) return;
    setSampleBusy(true);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/graphs/sample`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}),
      });
      const body = await res.json().catch(() => ({})) as { name?: string; errors?: string[] };
      if (!res.ok || !body.name) throw new Error(body.errors?.[0] ?? res.statusText);
      setSampleSession(`${projectId}/${body.name}`);
      openGraph(projectId, body.name);
      void refreshProjectGraphs(projectId);
    } catch (e) { setError(humanError(e)); }
    finally { setSampleBusy(false); }
  };
  // Background dispatch: the graph was created, but stay on a fresh draft in the same
  // project (the ⌘N path) instead of opening it; the list refresh makes it appear.
  const graphCreatedAndDraft = (pid: string) => {
    void refreshProjectGraphs(pid);
    setDrawerOpen(false);
    startDraft(pid);
  };
  const graphDeleted = (pid: string, graphName: string) => {
    const rest = (graphsByProject[pid] ?? []).filter((g) => g.name !== graphName);
    setGraphsByProject((m) => ({ ...m, [pid]: rest }));
    if (pid === projectId && graphName === name) {
      const next = rest[0]?.name ?? null;
      setCurrent({ projectId: pid, name: next });
      setData(null); setLive(null); setLiveStale(false); setSel({ type: "architect" }); setPanelTab("chat"); setLoadError("");
    }
    void refreshProjectGraphs(pid);
  };

  const graphStatusChanged = (pid: string, graphName: string, status: string) => {
    setGraphsByProject((m) => ({ ...m, [pid]: m[pid]?.map((g) => g.name === graphName ? { ...g, status } : g) }));
    void refreshProjectGraphs(pid);
  };

  // ---- derived view state ----
  const graph = data?.graph;
  const isSampleGraph = sampleSession !== null && sampleSession === curKey
    || (data as (GraphData & { sample?: boolean }) | null)?.sample === true;
  const legacy = data?.legacy ?? activeGraphs?.find((g) => g.name === name)?.legacy;
  const title = name ? graphTitle(name, activeGraphs?.find((g) => g.name === name)?.title ?? data?.title) : "";
  const proposal = data?.proposal;
  // A new proposal version (or a new graph) opens the diff automatically.
  const proposalKey = proposal ? `${projectId}/${name}/${proposal.graph.version}/${proposal.createdAt}` : null;
  useEffect(() => {
    if (proposalKey && proposalKey !== seenProposalKey) {
      setSeenProposalKey(proposalKey);
      setCanvasMode("proposed");
      setSel({ type: "architect" });
      setPanelTab("chat");
    } else if (!proposalKey && seenProposalKey) {
      setSeenProposalKey(null);
      setCanvasMode("current");
    }
  }, [proposalKey, seenProposalKey]);

  const graphDiff = useMemo(() => proposal && graph ? diffGraph(graph, proposal.graph) : null, [proposal, graph]);

  // Entering Proposed mode (toggle or proposal arrival): fit once so nothing clips;
  // a pending warning-jump pan wins over the fit.
  useEffect(() => {
    const entered = prevCanvasModeRef.current !== "proposed" && canvasMode === "proposed";
    prevCanvasModeRef.current = canvasMode;
    if (canvasMode !== "proposed") return;
    if (pendingPanRef.current) {
      if (!panToNode(pendingPanRef.current)) {
        // RF store catches up after the mode-switch render; one retry next frame.
        const id = pendingPanRef.current;
        requestAnimationFrame(() => { if (pendingPanRef.current === id) panToNode(id); });
      }
      return;
    }
    if (entered) flowRef.current?.fitView({ padding: fitPaddingRef.current, maxZoom: 1, duration: 0 });
  }, [canvasMode, sel, data]); // eslint-disable-line react-hooks/exhaustive-deps

  // While SSE is stale, `live` is frozen: read statuses/panels/run state from the polled snapshot (data.live, restocked by the poll above).
  const effLive = liveStale ? (data?.live ?? null) : live;
  // Run/pause + finish/reopen for the header button and the ⌘K palette. Finish/reopen
  // mirror the sidebar row calls (finish keeps the server unsaved-work guard; the
  // sidebar's force-after-refusal confirm flow is not replicated in the palette).
  const toggleRun = async () => {
    if (legacy || !client || !name) return;
    if (effLive?.status !== "running" && noModel) { setError("No model connected. Add one in Settings → Models."); return; }
    try {
      const wasRunning = effLive?.status === "running";
      if (wasRunning) await client.pause(name); else await client.run(name);
      await refresh();
      announce(wasRunning ? "Run paused" : "Run running");
    } catch (e) { setError(humanError(e)); }
  };
  // Start the graph from an existing branch or PR head (first start only; the server refuses later).
  const startFromBase = async () => {
    if (legacy || !client || !name) return;
    const branch = baseBranch.trim();
    const pr = basePr.trim();
    if (!branch && !pr) { setError("Enter a branch or a PR number"); return; }
    if (branch && pr) { setError("Choose a branch or a PR, not both"); return; }
    setBasePending(true);
    try {
      await client.run(name, { ...(branch ? { fromBranch: branch } : {}), ...(pr ? { fromPr: pr } : {}) });
      setBasePopOpen(false); setBaseBranch(""); setBasePr("");
      await refresh();
      announce("Run started");
    } catch (e) { setError(humanError(e)); }
    finally { setBasePending(false); }
  };
  // Stop (header): two-click arm, then POST /run/stop (= pauseRun server-side: scheduler task aborted,
  // status paused, completed nodes kept; Resume restarts the task). Palette stop below revalidates first.
  const stopRun = async () => {
    if (legacy || !client || !name) return;
    if (!stopArmed) { setStopArmed(true); return; }
    setStopArmed(false);
    try {
      await client.stop(name);
      await refresh();
      announce("Run stopped");
    } catch (e) { setError(humanError(e)); }
  };
  useEffect(() => {
    if (!stopArmed) return;
    const t = window.setTimeout(() => setStopArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [stopArmed]);
  useEffect(() => { if (effLive?.status !== "running") setStopArmed(false); }, [curKey, effLive?.status]);
  // (Finish/reopen for the palette live beside it below, revalidating before they POST.)
  // Run export bundle (graph + node status/transcripts, JSON) from the server; the anchor's
  // navigation downloads it under the Content-Disposition filename. Same-origin GET, no auth headers.
  const exportBundle = () => {
    if (!client || !name) return;
    const a = document.createElement("a");
    a.href = client.exportUrl(name);
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  // Standalone HTML of the CURRENT graph (never a pending proposal), downloaded via a Blob URL.
  const exportHtml = () => {
    if (!graph) return;
    try {
      const html = buildPlanDiagramHtml(graph, { title: String(title || graph.name), goal: graph.goal });
      const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
      const a = document.createElement("a");
      a.href = url;
      a.download = `${graph.name.replace(/[/\\]/g, "-") || "graph"}-graph.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(`Export HTML failed: ${humanError(e)}`);
    }
  };
  const statuses: Record<string, RunNodeStatus> = graph
    ? Object.fromEntries(graph.nodes.map((n) => [n.id, effLive?.nodes[n.id]?.status ?? "waiting"]))
    : NO_STATUSES;
  // Outline statuses by qualified id, so subgraph children show their own run state (live.nodes keys them flattened).
  const outlineStatuses: Record<string, RunNodeStatus> = effLive
    ? { ...statuses, ...Object.fromEntries(Object.entries(effLive.nodes).map(([id, n]) => [id, n.status])) }
    : statuses;
  const inbox = effLive?.inbox.filter((i) => !i.resolved) ?? [];
  const nodeById = (id: string) => graph?.nodes.find((n) => n.id === id);
  /** Nodes waiting on the user: an unresolved question or held command (failures are shown as failed). */
  const attention: Record<string, boolean> = {};
  for (const it of inbox) if (it.kind !== "failed") attention[it.node] = true;

  const failedRows: ActivityRow[] = [];
  const attentionRows: ActivityRow[] = [];
  const runningRows: ActivityRow[] = [];
  const doneRows: ActivityRow[] = [];
  if (graph) {
    for (const n of graph.nodes) {
      const st = statuses[n.id]!;
      const row = (group: ActivityRow["group"], text: string): ActivityRow => ({
        key: n.id, group, title: n.title, text,
        selected: sel.type === "node" && sel.id === n.id, onClick: () => select({ type: "node", id: n.id }),
      });
      if (st === "failed") {
        const why = effLive?.nodes[n.id]?.failure ?? inbox.find((i) => i.node === n.id && i.kind === "failed")?.text ?? "";
        failedRows.push(row("failed", why.slice(0, 120)));
      } else if (attention[n.id] || isHeldStatus(st)) {
        const it = inbox.find((i) => i.node === n.id && i.kind !== "failed");
        const prefix = it && it.kind === "held" ? (it.reason === "graph PR merge" ? "Held merge: " : "Held command: ") : "";
        attentionRows.push(row("attention", it ? prefix + it.text.slice(0, 120) : ST[st]?.label ?? ""));
      } else if (st === "running") runningRows.push(row("running", ""));
      else if (st === "done") doneRows.push(row("done", ""));
    }
  }
  const skillCount = (data?.skillProposals?.length ?? 0) + (data?.knowledgeProposals?.length ?? 0);
  const proposalWarnings = graphDiff ? graphAccessFlags(graphDiff).filter((f) => f.severity === "warning").length : 0;
  const proposalRows: ActivityRow[] = graph && proposal ? [{
    key: "proposal", group: "proposal", title: `Architect proposal v${proposal.graph.version}`,
    text: proposalWarnings ? `⚠${proposalWarnings}: review it` : "review it", badge: (proposal ? 1 : 0) + skillCount,
    selected: sel.type === "architect", onClick: () => { select({ type: "architect" }); if (graphDiff) setCanvasMode("proposed"); },
  }] : [];
  if (skillCount) proposalRows.push({
    key: "skill-proposals", group: "proposal", title: "Skill and knowledge proposals",
    text: `${skillCount} waiting on you: review in Architect`, badge: skillCount,
    selected: sel.type === "architect", onClick: () => select({ type: "architect" }),
  });
  const activityRows = [...failedRows, ...attentionRows, ...proposalRows, ...runningRows];

  // Polled summaries with the open graph's live state merged over them (SSE is faster than the poll;
  // while liveStale the polled values win).
  const mergedGraphs = useMemo(() => {
    const out: Record<string, GraphSummary[] | undefined> = {};
    for (const [pid, list] of Object.entries(graphsByProject)) {
      out[pid] = list?.map((g) => {
        if (!live || liveStale || !data || `${pid}/${g.name}` !== curKey) return g;
        const counts: Record<string, number> = {};
        // Rollup entries duplicate their children's statuses: count real nodes only.
        for (const n of Object.values(live.nodes)) if (!n.subgraph) counts[n.status] = (counts[n.status] ?? 0) + 1;
        return {
          // Finish/Reopen updates the list immediately; SSE may still show the opposite status.
          ...g, status: g.status === "finished" || live.status === "finished" ? g.status : live.status,
          counts: Object.keys(counts).length ? counts : g.counts,
          maxAttemptRaises: g.legacy || data.legacy ? [] : maxAttemptRaiseIds(live),
          userItems: g.legacy || data.legacy ? [] : live.inbox.filter(needsUser).map((i) => ({ id: i.id, node: i.node, reason: i.reason, text: i.text })),
          actions: (live.actions ?? []).slice(-10).map((a) => ({ id: a.id, tool: a.tool, title: a.title, reasoning: a.reasoning })),
          needYou: g.legacy || data.legacy ? 0 : countRunAttention(live) + (data.proposal ? 1 : 0) + (data.skillProposals?.length ?? 0) + (data.knowledgeProposals?.length ?? 0),
        };
      });
    }
    return out;
  }, [graphsByProject, live, liveStale, data, curKey]);

  // Live-region announcements: graph opened, node selected, run transitions, search count.
  useEffect(() => {
    if (!curKey || !data || !graph || data.graph.name !== name) return;
    if (openedGraphRef.current === curKey) return;
    openedGraphRef.current = curKey;
    announce(`${title || graph.name} opened — ${graph.nodes.length} node${graph.nodes.length === 1 ? "" : "s"}`);
  }, [curKey, data, graph, name, title, announce]);
  useEffect(() => {
    const status = effLive?.status ?? null;
    if (prevRunRef.current.key !== curKey) { prevRunRef.current = { key: curKey, status }; return; }
    if (prevRunRef.current.status === status) return;
    const prev = prevRunRef.current.status;
    prevRunRef.current = { key: curKey, status };
    if (prev === null || !status) return; // first status for a graph is a baseline, not a transition
    if (status === "running") announce("Run running");
    else if (status === "paused") announce("Run paused");
    else if (status === "finished" || status === "done") announce("Run finished");
  }, [curKey, effLive?.status, announce]);
  useEffect(() => {
    if (!query.trim()) { prevSearchCountRef.current = null; return; }
    const t = window.setTimeout(() => {
      const count = searchGraphs(projects, mergedGraphs, query).length;
      if (prevSearchCountRef.current === count) return;
      prevSearchCountRef.current = count;
      announce(`${count} search result${count === 1 ? "" : "s"}`);
    }, 600);
    return () => window.clearTimeout(t);
  }, [query, projects, mergedGraphs, announce]);

  // Palette items are render-time snapshots and can go stale while the palette is open,
  // so palette activations revalidate against the server before acting. Returning a
  // string keeps the palette open with that inline error instead of closing.
  const paletteOpenGraph = async (pid: string, graphName: string): Promise<void | string> => {
    try { await projectApi(pid).graph(graphName); }
    catch (e) {
      void refreshProjectGraphs(pid);
      return e instanceof ApiError && e.status === 404 ? "That graph no longer exists" : "Could not open that graph. Try again.";
    }
    openGraph(pid, graphName);
  };
  const paletteSelectNode = (id: string): void | string => {
    if (!graph?.nodes.some((n) => n.id === id)) return "That node no longer exists";
    select({ type: "node", id });
  };
  /** Fresh snapshot of the open graph for palette run actions; null (with message) when it cannot be read. */
  const paletteFresh = async (): Promise<{ fresh: GraphData } | { error: string }> => {
    if (!client || !name) return { error: "No graph is open" };
    try {
      const fresh = await client.graph(name);
      if (fresh.graph.name === name && curKeyRef.current === `${projectId}/${name}`) setData(fresh);
      return { fresh };
    } catch (e) {
      return { error: e instanceof ApiError && e.status === 404 ? "That graph no longer exists" : "Could not refresh the run. Try again." };
    }
  };
  const paletteToggleRun = async (): Promise<void | string> => {
    if (legacy || !client || !name) return "Run is not available here";
    const r = await paletteFresh();
    if ("error" in r) return r.error;
    const st = r.fresh.live?.status;
    if (st === "finished") {
      if (projectId) graphStatusChanged(projectId, name, "finished");
      return "Graph finished — reopen it first";
    }
    if (st !== "running" && noModel) return "No model connected. Add one in Settings → Models.";
    try {
      if (st === "running") await client.pause(name); else await client.run(name);
      await refresh();
      announce(st === "running" ? "Run paused" : "Run running");
    } catch (e) { return humanError(e); }
  };
  const paletteStopRun = async (): Promise<void | string> => {
    if (legacy || !client || !name) return "Run is not available here";
    const r = await paletteFresh();
    if ("error" in r) return r.error;
    if (r.fresh.live?.status !== "running") return "Run is not running";
    try {
      await client.stop(name);
      await refresh();
      announce("Run stopped");
    } catch (e) { return humanError(e); }
  };
  const paletteFinish = async (): Promise<void | string> => {
    if (!client || !name || !projectId) return "No graph is open";
    const r = await paletteFresh();
    if ("error" in r) return r.error;
    if (r.fresh.live?.status === "finished") {
      graphStatusChanged(projectId, name, "finished");
      return "Graph finished — reopen it first";
    }
    try {
      await client.finishGraph(name);
      graphStatusChanged(projectId, name, "finished");
      await refresh();
    } catch (e) {
      if (e instanceof ApiError && e.unsaved?.length)
        return `Cannot finish: unsaved work — ${e.unsaved.map((u) => `${u.kind} ${u.name}: ${u.detail}`).join("; ")}`;
      return humanError(e);
    }
  };
  const paletteReopen = async (): Promise<void | string> => {
    if (!client || !name || !projectId) return "No graph is open";
    const r = await paletteFresh();
    if ("error" in r) return r.error;
    if (r.fresh.live?.status !== "finished") {
      void refreshProjectGraphs(projectId);
      return "That graph is not finished";
    }
    try {
      const { status } = await client.reopenGraph(name);
      graphStatusChanged(projectId, name, status);
      await refresh();
    } catch (e) { return humanError(e); }
  };
  const paletteRetryNode = async (): Promise<void | string> => {
    if (legacy || !client || !name || sel.type !== "node") return "No failed node selected";
    const nodeId = sel.id;
    const r = await paletteFresh();
    if ("error" in r) return r.error;
    const freshTitle = r.fresh.graph.nodes.find((n) => n.id === nodeId)?.title;
    if (!freshTitle) return "That node no longer exists";
    if (r.fresh.live?.nodes[nodeId]?.status !== "failed") return "That node is not failed";
    if (noModel) return "No model connected. Add one in Settings → Models.";
    try {
      await client.retryNode(name, nodeId);
      await refresh();
      announce(`Retrying ${freshTitle}`);
    } catch (e) { return humanError(e); }
  };

  // ⌘K palette actions, from handlers/data already in App (run actions revalidate above).
  const paletteActions: PaletteAction[] = [];
  const newGraphPid = projectId ?? projects.find((p) => !p.missing)?.id;
  if (newGraphPid) paletteActions.push({
    id: "new-graph", label: "New graph", hint: projects.find((p) => p.id === newGraphPid)?.name,
    run: () => { setDrawerOpen(false); startDraft(newGraphPid); },
  });
  paletteActions.push({ id: "settings", label: "Settings", run: () => openSettings() });
  // Settings deep links for plain palette search (plainOnly keeps the `>` list unchanged):
  // one entry per tab plus the fields people actually search for by name.
  // `hint` is the displayed purpose text; search keywords live in `keywords` (never dumped as meta).
  const settingsLinks: Array<{ id: string; label: string; hint: string; keywords: string; tab: SettingsTab }> = [
    { id: "set-models", label: "Settings · Models", hint: "Providers, model picks and custom endpoints", keywords: "providers sign in credentials accounts endpoints custom url api model picks architect default title", tab: "models" },
    { id: "set-run", label: "Settings · Run limits", hint: "Attempt, token and timeout limits", keywords: "limits attempts tokens timeout", tab: "run" },
    { id: "set-containers", label: "Settings · Runtime & Git", hint: "Containers, Podman and Git settings", keywords: "containers podman git pr runtime", tab: "containers" },
    { id: "set-skills", label: "Settings · Skills", hint: "Global and project skill instructions", keywords: "skill instructions global project", tab: "skills" },
    { id: "set-appearance", label: "Settings · Appearance", hint: "Theme and colour preferences", keywords: "theme color colour dark light", tab: "appearance" },
    { id: "set-webhook", label: "Settings · Webhook", hint: "Webhook notifications in Models", keywords: "webhook notifications accounts models", tab: "models" },
    { id: "set-pr-backend", label: "Settings · PR backend (Runtime & Git)", hint: "GitHub pull-request backend in Runtime & Git", keywords: "pr backend github pull request runtime git", tab: "containers" },
    { id: "set-host-gate", label: "Settings · Host-gate review (Run limits)", hint: "Host-gate review in Run limits", keywords: "host gate review run limits", tab: "run" },
    { id: "set-token-budgets", label: "Settings · Token budgets (Run limits)", hint: "Token budget warnings and stops in Run limits", keywords: "token budget warn stop tokens run limits", tab: "run" },
    { id: "set-max-attempts", label: "Settings · Max attempts (Run limits)", hint: "Maximum attempts per node in Run limits", keywords: "max attempts per node run limits", tab: "run" },
    ...(projectId ? [{ id: "set-automations", label: "Settings · Automations", hint: "Schedules and automation jobs", keywords: "schedule automation cron", tab: "automations" as SettingsTab }] : []),
  ];
  for (const link of settingsLinks) paletteActions.push({ ...link, group: "settings", plainOnly: true, run: () => openSettings(link.tab, null, link.id === "set-webhook" ? "settings-webhook" : link.id === "set-pr-backend" ? "settings-pr-backend" : link.id === "set-host-gate" ? "settings-host-gate" : link.id === "set-token-budgets" ? "settings-token-budgets" : link.id === "set-max-attempts" ? "settings-max-attempts" : null) });
  paletteActions.push({ id: "library", label: "Open library", run: () => setLibraryOpen(true) });
  paletteActions.push({ id: "shortcuts", label: "Keyboard shortcuts", run: () => setShortcutsOpen(true) });
  paletteActions.push({ id: "toggle-sidebar", label: "Toggle sidebar", run: toggleCollapsed });
  if (graph) paletteActions.push({
    id: "toggle-outline", label: "Toggle text outline", hint: outlineOpen ? "outline on" : "canvas on",
    keywords: "outline text accessible list tree keyboard screen reader",
    run: () => setOutlineOpen((v) => !v),
  });
  paletteActions.push({
    id: "toggle-minimap", label: "Toggle minimap", hint: `minimap ${minimapPref}`,
    run: () => setMinimapPref(minimapPref === "off" ? "on" : "off"),
  });
  paletteActions.push({
    id: "toggle-edgelabels", label: "Toggle edge labels", hint: `edge labels ${edgeLabelPref}`,
    run: () => setEdgeLabelPref(edgeLabelPref === "on" ? "off" : "on"),
  });
  if (projectId) paletteActions.push({ id: "automations", label: "Automations", hint: "Settings", run: () => openSettings("automations") });
  // Exports live in the palette too: on narrow screens they leave the header (mobile.css).
  if (!draft && client && name && graph) {
    paletteActions.push({ id: "export-html", label: "Export HTML", run: exportHtml });
    paletteActions.push({ id: "export-bundle", label: "Export bundle", run: exportBundle });
  }
  if (!draft && client && name && graph && !legacy) {
    const curSummary = mergedGraphs[projectId!]?.find((g) => g.name === name);
    // No run doc yet (status "draft" / version 0): Finish would 409, so do not offer it.
    const curNeverRun = curSummary ? isNeverRunGraph(curSummary) : !!data?.draft || graph.version === 0;
    const palFinished = effLive?.status === "finished" || curSummary?.status === "finished";
    const palStatus = effLive?.status;
    // One verb per transition: finished graphs offer Reopen below, never a straight Resume.
    if (!palFinished && graph.nodes.length && (palStatus === "running" || !noModel)) paletteActions.push({
      id: "run-toggle",
      label: palStatus === "running" ? "Pause run"
        : palStatus === "paused" || palStatus === "attention" ? "Resume run"
        : effLive && palStatus !== "draft" ? "Resume run" : "Run graph",
      keywords: "run resume restart pause",
      run: () => paletteToggleRun(),
    });
    if (palStatus === "running") paletteActions.push({
      id: "stop-run", label: "Stop run", hint: "Completed nodes are kept", keywords: "stop halt run",
      run: () => paletteStopRun(),
    });
    if (palFinished) {
      paletteActions.push({ id: "reopen", label: "Reopen run", hint: "back to paused/attention", keywords: "reopen rewind restart resume", run: () => paletteReopen() });
    } else if (!curNeverRun) {
      paletteActions.push({ id: "finish", label: "Finish graph", keywords: "finish complete stop", run: () => paletteFinish() });
    }
    const selNode = sel.type === "node" ? graph.nodes.find((n) => n.id === sel.id) : undefined;
    if (selNode && statuses[selNode.id] === "failed") paletteActions.push({
      id: "retry-node", label: `Retry node ${selNode.title}`, keywords: "retry fresh restart node rewind",
      run: () => paletteRetryNode(),
    });
    // No palette Reset: its confirm+force flow lives only in the sidebar row (Sidebar renderConfirmBox).
  }

  // Ctrl/Cmd+K toggles the palette; Ctrl/Cmd+1-9 (and ⌘0 for the 10th) opens the nth
  // graph in visible sidebar order (search results while searching, else
  // pinned->main->snoozed->settled as shown); while the palette is open it also closes it.
  // Guard is contenteditable-only, like Ctrl/Cmd+B/N above: inputs/textareas/selects
  // (composers included) let the palette open. Keys pressed inside sandboxed iframe
  // previews never reach this listener — unfixable from the parent.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      const inEditable = t?.isContentEditable === true;
      if (e.key.toLowerCase() === "k") {
        // Toggle-off first: with the palette open its input has focus, so the guard must not block closing.
        if (paletteOpen) { e.preventDefault(); setPaletteOpen(false); return; }
        if (settingsOpen || inEditable) return;
        e.preventDefault();
        setPaletteOpen(true);
      } else if (e.key === ",") {
        // Ctrl/Cmd+, opens Settings (same contenteditable-only guard as ⌘K).
        if (settingsOpen || paletteOpen || inEditable) return;
        e.preventDefault();
        openSettings();
      } else if (/^[0-9]$/.test(e.key)) {
        if (settingsOpen || inEditable) return;
        let visible = searchGraphs(projects, mergedGraphs, query);
        if (!query.trim()) {
          // Mirror the rendered shelf order: pinned -> main -> snoozed (if shown) -> settled (if shown).
          const flat = splitFlatGraphs(projects, mergedGraphs);
          visible = [
            ...flat.pinned, ...flat.main,
            ...(lsGet("graphview:snoozed-shown") === "1" ? flat.snoozed : []),
            ...(lsGet("graphview:settled-shown") === "1" ? flat.finished : []),
          ];
        }
        const n = e.key === "0" ? 10 : Number(e.key);
        const entry = visible[n - 1];
        if (!entry) return;
        e.preventDefault();
        if (paletteOpen) setPaletteOpen(false);
        openGraph(entry.project.id, entry.graph.name);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openGraph, paletteOpen, projects, query, settingsOpen, mergedGraphs]);

  // Ctrl/Cmd+O toggles the text outline (only with a graph open; ⌘K's contenteditable-only guard).
  const hasGraph = !!graph;
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "o") return;
      if (!hasGraph || settingsOpen || paletteOpen || libraryOpen || shortcutsOpen || connectOpen) return;
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable) return;
      e.preventDefault();
      setOutlineOpen((v) => !v);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hasGraph, settingsOpen, paletteOpen, libraryOpen, shortcutsOpen, connectOpen, setOutlineOpen]);

  // "?" (or F1) opens the shortcuts dialog when not typing (guard editable targets, like ⌘B);
  // "/" focuses the sidebar filter (uncollapsing/opening the drawer first when needed).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (settingsOpen || paletteOpen || libraryOpen || shortcutsOpen) return;
      const t = e.target as HTMLElement | null;
      const typing = !!(t?.isContentEditable || t?.closest?.("input, textarea, select"));
      if (e.key === "?" || e.key === "F1") {
        if (typing) return;
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (e.key !== "/" || typing) return;
      e.preventDefault();
      if (isMobile) setDrawerOpen(true);
      else if (collapsed) { collapsedTouched.current = true; setCollapsed(false); }
      requestAnimationFrame(() => {
        document.querySelector<HTMLInputElement>('input[aria-label="Search graphs across all projects"]')
          ?.focus({ preventScroll: true });
      });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen, paletteOpen, libraryOpen, shortcutsOpen, isMobile, collapsed]);

  const railAlert = useMemo(() => {
    let need = false;
    for (const list of Object.values(mergedGraphs)) {
      for (const g of list ?? []) {
        if ((g.counts.failed ?? 0) > 0) return "failed" as const;
        if (g.needYou > 0) need = true;
      }
    }
    return need ? ("attention" as const) : null;
  }, [mergedGraphs]);

  const snapshots = useMemo<GraphSnapshot[]>(() => Object.entries(mergedGraphs).flatMap(([pid, list]) =>
    (list ?? []).filter((g) => !g.invalid).map((g) => ({
      key: `${pid}/${g.name}`, name: graphTitle(g.name, g.title), status: g.status, needYou: g.needYou, failed: g.counts.failed ?? 0,
      maxAttemptRaises: g.maxAttemptRaises, userItems: g.userItems, actions: g.actions,
    }))), [mergedGraphs]);
  /** Header badge total: sidebar needYou sums while closed; the fetched fleet count while open. */
  const fleetCount = fleetOpen && fleetItems ? fleetItems.length : snapshots.reduce((sum, g) => sum + g.needYou, 0);
  useEffect(() => {
    const need = snapshots.reduce((sum, g) => sum + g.needYou, 0);
    const failed = snapshots.reduce((sum, g) => sum + g.failed, 0);
    updateTabAttention(need, failed, title);
  }, [snapshots, title]);
  const polledIds = pollKey ? pollKey.split("|") : [];
  const notifierReady = projectsLoaded && polledIds.length > 0 && polledIds.every((id) => graphsByProject[id] !== undefined);

  // Open a graph from a notification (or a deep link), then select its node/item once it has loaded.
  const pendingFocus = useRef<{ key: string; node?: string; item?: string } | null>(null);
  /** Launch-URL node/item and the graph it belongs to, focused the first time that graph has loaded. */
  const bootFocus = useRef(bootLink && (bootLink.node || bootLink.item)
    ? { key: bootLink.project && bootLink.graph ? `${bootLink.project}/${bootLink.graph}` : undefined, node: bootLink.node, item: bootLink.item }
    : null);
  const openFromNotification = useCallback((key: string) => {
    const cut = key.lastIndexOf("/");
    if (cut < 0) return;
    pendingFocus.current = { key };
    openGraph(key.slice(0, cut), key.slice(cut + 1));
    setSettingsOpen(false);
  }, [projectId, name]); // eslint-disable-line react-hooks/exhaustive-deps
  const openFromNotificationRef = useRef(openFromNotification);
  openFromNotificationRef.current = openFromNotification;
  /** F1: open a fleet item's graph (and node) from another project, like a notification. */
  const openFleetItem = (item: FleetItem) => {
    setFleetOpen(false);
    if (item.node) pendingFocus.current = { key: `${item.projectId}/${item.graph}`, node: item.node, ...(item.inboxId ? { item: item.inboxId } : {}) };
    openGraph(item.projectId, item.graph);
  };
  const fleetActions = {
    onAnswer: async (item: FleetItem, text: string) => { await projectApi(item.projectId).answer(item.graph, item.node!, item.taskId!, text); await refreshFleet(); },
    onDecideHeld: async (item: FleetItem, allow: boolean) => { await projectApi(item.projectId).decideHeld(item.graph, item.node!, item.taskId!, allow); await refreshFleet(); },
    onRetry: async (item: FleetItem) => { await projectApi(item.projectId).retryNode(item.graph, item.node!); await refreshFleet(); },
    onApprove: async (item: FleetItem) => {
      const c = projectApi(item.projectId);
      if (item.kind === "skill-proposal") await c.approveSkillProposal(item.graph, item.proposalId!);
      else await c.approve(item.graph);
      await refreshFleet();
    },
    onDiscard: async (item: FleetItem) => {
      const c = projectApi(item.projectId);
      if (item.kind === "skill-proposal") await c.rejectSkillProposal(item.graph, item.proposalId!);
      else await c.discard(item.graph);
      await refreshFleet();
    },
    onOpen: openFleetItem,
    onClose: () => setFleetOpen(false),
  };
  useEffect(() => {
    if (bootFocus.current && curKey && data && !(data.live && !effLive)) {
      // Only the graph named by the link may take its focus; a stale link must not hit a same-id node elsewhere.
      if (!bootFocus.current.key || bootFocus.current.key === curKey) pendingFocus.current = { ...bootFocus.current, key: curKey };
      bootFocus.current = null;
    }
    const pf = pendingFocus.current;
    if (!pf || pf.key !== curKey || !data || (data.live && !effLive)) return;
    pendingFocus.current = null;
    const byId = (id?: string) => (id ? data.graph.nodes.find((n) => n.id === id) : undefined);
    // The SSE inbox can lag the polled snapshot (or be absent while it connects), so fall back to data.live.
    const itemNode = pf.item
      ? (effLive?.inbox.find((i) => i.id === pf.item) ?? data.live?.inbox.find((i) => i.id === pf.item))?.node
      : undefined;
    const named = byId(itemNode) ?? byId(pf.node);
    // A stale link opens the graph home (Architect) instead of some unrelated attention item.
    const target = named ?? (pf.node || pf.item
      ? undefined
      : data.graph.nodes.find((n) => attention[n.id]) ?? data.graph.nodes.find((n) => statuses[n.id] === "failed"));
    setSel(target ? { type: "node", id: target.id } : { type: "architect" });
    setPanelTab(target ? "node" : "chat");
    if (target) announce(`${target.title} selected`);
  }); // runs after every render; cheap and guarded by the ref

  const toggleNotify = async () => {
    if (notifyActive) {
      disableNotifications(); setNotifyOn(false); setNotifyHint("");
      return;
    }
    const perm = await enableNotifications(); // must be the first thing in the click handler (user gesture)
    setNotifyPerm(perm);
    setNotifyOn(perm === "granted" && getNotifyPrefs().enabled);
    setNotifyHint(
      perm === "denied" ? "Notifications are blocked: allow them in the browser's site settings."
        : perm === "unsupported" ? "This browser does not support notifications."
          : perm === "default" ? "Permission was not granted."
            : "");
  };
  const notifyState: NotifyState = notifyPerm === "denied" || notifyPerm === "unsupported" ? "blocked" : notifyActive ? "on" : "off";
  const notifyHintShown = notifyHint || (notifyState === "blocked" && notifyOn
    ? "Notifications are blocked in the browser." : "");

  // On a phone the drawer always shows the full list: the desktop rail (collapsed) state does not apply.
  const graphsLoadError = (!projectsLoaded && projectsError) || Object.values(graphsError).find(Boolean) || "";
  const retryLists = () => {
    setProjectsError(""); setGraphsError({});
    void loadProjects();
    projects.filter((p) => !p.missing).forEach((p) => void refreshProjectGraphs(p.id));
  };
  const retryGraphLoad = () => { setError(""); setLoadError(""); setGraphLoadRetry((c) => c + 1); };
  /** Header crumb: open the Projects popover (same intent as the sidebar Projects button). */
  const openProjectsPopover = () => { setDrawerOpen(true); setOpenProjectsNonce((n) => n + 1); };

  const sidebar = (
    <Sidebar drawer={isMobile} drawerOpen={drawerVisible(isMobile, drawerOpen)} onClose={() => setDrawerOpen(false)}
      loadError={graphsLoadError || undefined}
      loadingLists={!projectsLoaded || projects.some((p) => !p.missing && mergedGraphs[p.id] === undefined)}
      onRetryLoad={retryLists}
      projects={projects} graphsByProject={mergedGraphs} current={current} query={query} onQueryChange={setQuery}
      onOpen={openGraph} onProjectAdded={projectAdded} onProjectRemoved={projectRemoved}
      onGraphDeleted={graphDeleted} onNewGraph={(pid) => { setDrawerOpen(false); startDraft(pid); }} onGraphStatusChanged={graphStatusChanged}
      activity={graph && !draft ? { graph: curKey ?? graph.name, title, rows: activityRows, done: doneRows } : null}
      collapsed={isMobile ? false : collapsed} onToggleCollapsed={toggleCollapsed} railAlert={railAlert}
      onOpenSettings={(invoker) => { setDrawerOpen(false); openSettings("models", invoker); }}
      onAnnounce={announce}
      finishRequestRef={sidebarFinishRef}
      onOpenPalette={() => setPaletteOpen(true)}
      onOpenLibrary={() => setLibraryOpen(true)}
      onOpenShortcuts={() => setShortcutsOpen(true)}
      openProjectsNonce={openProjectsNonce}
      notify={{ state: notifyState, hint: notifyHintShown, onToggle: () => void toggleNotify() }} />
  );

  // Drag handle on the sidebar's right edge (expanded desktop only; the phone drawer is fixed-width).
  const sbHandle = !isMobile && !collapsed && (
    <div className={"resizer sb-resizer" + (sbResizing ? " resizing" : "")} role="separator" aria-orientation="vertical" aria-label="Resize sidebar" tabIndex={0}
      aria-valuenow={sbWidth} aria-valuemin={SB_MIN} aria-valuemax={SB_MAX} title="Drag to resize (double-click to reset)"
      onPointerDown={sbDown} onPointerMove={sbMove} onPointerUp={sbUp} onPointerCancel={sbUp} onKeyDown={sbKey}
      onDoubleClick={() => { sbTouched.current = true; setSbPref(SB_DEFAULT); }} />
  );

  const errorBar = (
    <>
      {shouldRenderDigestBanner(digestEvents?.length ?? 0, digestDismissed) && <div className="since-left-banner" role="status" aria-label="Since you left">
        <strong>Since you left</strong>
        <ul>{digestEvents?.slice(0, 8).map((event) => <li key={event.id}>{event.title}</li>)}</ul>
        {(digestEvents?.length ?? 0) > 8 && <span>and {(digestEvents?.length ?? 0) - 8} more…</span>}
        <button type="button" className="iconbtn" aria-label="Dismiss since you left" title="Dismiss"
          onClick={() => { setDigestDismissed(true); persistDigestDismissal(digestKey, (key) => lsSet(LS_DIGEST_DISMISSED, key)); }}>×</button>
      </div>}
      {!missingDismissed && projects.filter((p) => p.missing).map((p) => (
        <div className="missing-banner" role="alert" key={p.id}>
          <span>{p.name} isn't at {p.path} — Move it back to that folder and reload.</span>
          <button type="button" className="sm" onClick={() => void (async () => {
            try { await api.removeProject(p.id); projectRemoved(p.id); }
            catch (e) { setError(humanError(e)); }
          })()}>Remove from Graphview</button>
          <button type="button" className="iconbtn" aria-label={`Dismiss missing project ${p.name}`} title="Dismiss" onClick={() => setMissingDismissed(true)}>×</button>
        </div>
      ))}
      {offline && <div className="errors" role="alert">You're offline — changes will not send.</div>}
      {error && (
        <div className="errors" style={{ margin: 12 }} role="alert">{error}
          <button type="button" className="iconbtn" aria-label="Dismiss error" title="Dismiss" onClick={() => setError("")}>×</button>
        </div>
      )}
    </>
  );
  const empty = (title: string, hint: string, action?: ReactNode) => (
    <div className="maincol">
      <header className="phone-only-bar">{menuButton}<div className="crumb"><b>Graphview</b></div></header>
      <div className="empty center"><h2>{title}</h2><div>{hint}</div>{action}</div>
      {errorBar}
    </div>
  );
  const newGraphButton = projectId && (
    <button className="primary sm" onClick={() => startDraft(projectId)}><Icon.Plus /> New graph</button>
  );
  // First-run landing actions: with no model the primary CTA opens the connect sheet instead of a draft.
  const landingActions = projectId && (
    <div className="empty-actions">
      <button className="primary sm" onClick={(e) => noModel ? openConnect(e.currentTarget) : startDraft(projectId)}><Icon.Plus /> New graph</button>
      <button className="sm" disabled={sampleBusy} onClick={() => void createSample()}>{sampleBusy ? "Adding sample…" : "See a sample graph"}</button>
    </div>
  );

  // Phone top bar: opens the drawer. Shown in every state so the sidebar is always reachable.
  const menuButton = isMobile && (
    <button className="iconbtn menu-btn" aria-label="Open sidebar" title="Projects and graphs"
      aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}><Icon.Menu /></button>
  );

  let content;
  // The header error strip auto-expires after 6s, so a failed projects load must key off
  // projectsError (not the transient `error`) or this falls back to "Loading…" forever.
  if (!projectsLoaded && !projectsError && !error) content = empty("Loading…", "");
  else if (draft && projects.some((p) => p.id === draft.projectId)) {
    const dClient = projectApi(draft.projectId);
    const dName = projects.find((p) => p.id === draft.projectId)?.name ?? draft.projectId;
    content = (
      <div className="maincol">
        <header>
          {menuButton}
          <div className="crumb">
            <button type="button" className="proj crumb-proj-btn" title="Projects" onClick={openProjectsPopover}>{dName}</button>
            <span className="sep">/</span>
            <b>New graph</b>
          </div>
        </header>
        {errorBar}
        <main>
          <NewGraphPanel key={draft.projectId + draft.n} full client={dClient} initialTemplate={draftTemplate}
            hasAnyGraph={hasAnyGraph}
            onConnectModel={(invoker) => openConnect(invoker)}
            onCreated={(created) => graphCreated(draft.projectId, created)}
            onCreatedAndDraft={() => graphCreatedAndDraft(draft.projectId)}
            onOpenSettings={(tab, invoker) => openSettings(tab, invoker)} />
        </main>
      </div>
    );
  }
  else if (!projectsLoaded && projectsError) content = empty("Could not load projects", projectsError,
    <button className="primary sm" onClick={retryLists}>Retry</button>);
  else if (!client || !projectId) content = empty("No project", "Add a project folder from the sidebar.");
  else if (!name) {
    // A failed list load must not leave the main pane loading forever: `graphsError` is the
    // persistent per-project failure (the sidebar already surfaces it).
    const listError = projectId ? graphsError[projectId] : undefined;
    content = activeGraphs === undefined && !error
      ? listError
        ? empty("Could not load graphs", listError, <button className="primary sm" onClick={retryLists}>Retry</button>)
        : empty("Loading graphs…", "")
      : !activeGraphs?.length
        ? empty("Start your first graph", "Describe a goal and Graphview will plan and build it step by step.", landingActions)
        : empty("No graph open", "Pick a graph from the sidebar, or start a new one.", newGraphButton);
  } else if (!data || !graph) content = empty(loadError ? "Could not load" : loadStalled ? "Still loading…" : "Loading…",
    loadError || (loadStalled ? "The server may be restarting." : title),
    (loadError || loadStalled)
      ? <div><button className="primary sm" onClick={retryGraphLoad}>Retry</button>{newGraphButton}</div>
      : undefined);
  else {
    const isRunning = effLive?.status === "running";
    // One verb per transition: finished -> Reopen (previous status), paused/attention -> Resume.
    const isFinishedRun = effLive?.status === "finished";
    const hasLiveRun = !!effLive && effLive.status !== "draft";
    const primaryRunLabel = isRunning ? "Pause" : isFinishedRun ? "Reopen run" : hasLiveRun ? "Resume run" : "Run graph";
    const primaryRunAria = isRunning ? "Pause run" : isFinishedRun ? "Reopen run" : hasLiveRun ? "Resume run" : "Run graph";
    const firstFailed = failedRows[0];
    const attentionPillText = effLive?.status === "attention" && firstFailed ? `${failedRows.length} failed — ${firstFailed.title}` : null;
    // Header goal line: progress from live statuses; first ready = waiting node whose
    // forward inputs (loop/back edges excluded) are all done, or a root.
    const doneCount = graph.nodes.filter((n) => statuses[n.id] === "done").length;
    const loopEdges = backEdges(graph);
    const firstReady = graph.nodes.find((n) => statuses[n.id] === "waiting"
      && graph.edges.filter((e) => e.to === n.id && !loopEdges.includes(e)).every((e) => statuses[e.from] === "done"));
    const goalProgress = `${doneCount}/${graph.nodes.length} run${firstReady ? ` · starts with ${firstReady.title}` : ""}`;
    const runNoModel = !isRunning && !isFinishedRun && noModel && !legacy && !offline && graph.nodes.length > 0;
    const showRunHint = runHintOpen && runNoModel;
    // Live state, falling back to the initial snapshot (data.live) before the SSE stream connects.
    const graphRunning = (effLive ?? data.live)?.status === "running";
    const projectName = projects.find((p) => p.id === projectId)?.name ?? projectId;

    const nodeForPanel = sel.type === "node" ? nodeById(sel.id) : undefined;
    const activeTab: PanelTab = panelTab === "node" && nodeForPanel ? "node" : "chat";
    let panel;
    if (graphDiff && canvasMode === "proposed" && sel.type === "node" && proposal) {
      // Proposed-mode takeover, unchanged: the diff replaces the panel and the tabs hide with it.
      panel = <ProposalDiff key={projectId + graph.name + sel.id + proposal.createdAt}
        current={graph} proposalGraph={proposal.graph} diff={graphDiff} nodeId={sel.id}
        onBack={() => select({ type: "architect" })} />;
    } else {
      panel = (
        <div className="panelcol">
          <PanelTabs tab={activeTab} hasNode={!!nodeForPanel} onChange={(tab) => {
            userViewNavigation.current = true;
            setPanelTab(tab);
          }} />
          {/* Both panels stay mounted (hidden when inactive) so composer/editor drafts
              and streams survive tab switches; LS drafts (#1) back this up across remounts. */}
          {nodeForPanel && (
            <NodePanel key={projectId + graph.name + nodeForPanel.id} client={client} graph={graph} node={nodeForPanel} readOnly={!!legacy} graphRunning={graphRunning} status={statuses[nodeForPanel.id]!}
              graphKey={curKey ?? undefined} hidden={activeTab !== "node"}
              live={effLive?.nodes[nodeForPanel.id] ?? null} graphPr={effLive?.graphPr} providerCooldowns={effLive?.providerCooldowns} inbox={panelInbox(nodeForPanel, graph, inbox)}
              onAction={() => void refresh()} onBack={() => select({ type: "architect" })} onDismissToCanvas={() => setPhoneView("canvas")} onAnnounce={announce} onRunGraph={() => void toggleRun()}
              onOpenSettings={(tab, invoker) => openSettings(tab, invoker)} />
          )}
          <ArchitectPanel key={projectId + graph.name} client={client} graph={graph} readOnly={!!legacy} proposal={proposal ?? null}
            graphKey={curKey ?? undefined} hidden={activeTab !== "chat"}
            actions={effLive?.actions ?? []} raises={inbox.filter((i) => i.kind === "raise" && i.to === "architect")}
            skillProposals={data.skillProposals ?? []}
            knowledgeProposals={data.knowledgeProposals ?? []}
            hasArchitect={data.architect !== false} architectModel={data.architectModel || graph.defaultModel}
            referencedNodes={referencedIds.flatMap((id) => { const n = graph.nodes.find((x) => x.id === id); return n ? [{ id: n.id, title: n.title }] : []; })}
            onRemoveReferenced={(id) => setRefsState((prev) => ({ ...prev, ids: prev.ids.filter((x) => x !== id) }))}
            onClearReferenced={() => setRefsState((prev) => ({ ...prev, ids: [] }))}
            onRefresh={() => void refresh()}
            onOpenSettings={(tab, invoker) => openSettings(tab, invoker)}
            inProposed={canvasMode === "proposed"}
            onReview={graphDiff ? () => setCanvasMode(canvasMode === "proposed" ? "current" : "proposed") : undefined}
            onJumpToNode={(id) => { pendingPanRef.current = id; setCanvasMode("proposed"); select({ type: "node", id }); }}
            onApprove={async () => { await client.approve(graph.name); setCanvasMode("current"); setSeenProposalKey(null); await refresh(); }}
            onDiscard={async () => { await client.discard(graph.name); setCanvasMode("current"); setSeenProposalKey(null); await refresh(); }} />
        </div>
      );
    }

    content = (
      <div className="maincol">
        <header>
          {menuButton}
          <div className="crumbcol">
            <div className="crumb">
              <button type="button" className="proj crumb-proj-btn" title="Projects" onClick={openProjectsPopover}>{projectName}</button>
              <span className="sep">/</span>
              <b title={graph.goal || title}>{title}</b>
            </div>
            {graph.goal && (
              <div className="goal-line">
                <span className="goal-text">{graph.goal}</span>
                <span className="goal-prog">· {goalProgress}</span>
              </div>
            )}
          </div>
          <span className="spacer" />
          <button type="button" className="sm" onClick={() => setFleetOpen(true)}
            aria-label={`Needs you across all projects${fleetCount ? ` (${fleetCount} waiting)` : ""}`} title="Everything waiting on you, across all projects">
            Needs you{fleetCount > 0 && <span className="fleet-badge">{fleetCount}</span>}
          </button>
          {attentionPillText && firstFailed ? (
            <button type="button" className={"runstat " + effLive!.status} title="nodes run in the project folder; review with git diff"
              style={{ background: "none", border: "none", padding: 0, font: "inherit", cursor: "pointer" }}
              aria-label={`Open failed node ${firstFailed.title}`}
              onClick={() => select({ type: "node", id: firstFailed.key })}>
              {attentionPillText}
              {effLive?.usage && usageAmountLabel(effLive.usage) && (
                <span title={usageTitle(effLive.usage)}
                  style={effLive.budget === "warn" ? { color: "var(--attention)" } : effLive.budget === "stop" ? { color: "var(--failed)" } : undefined}>
                  · {usageAmountLabel(effLive.usage)}
                </span>)}
            </button>
          ) : (
            <span className={"runstat " + (effLive?.status ?? "idle")} title="nodes run in the project folder; review with git diff">
              {effLive ? effLive.status : "not run yet"}
              {effLive?.usage && usageAmountLabel(effLive.usage) && (
                <span title={usageTitle(effLive.usage)}
                  style={effLive.budget === "warn" ? { color: "var(--attention)" } : effLive.budget === "stop" ? { color: "var(--failed)" } : undefined}>
                  · {usageAmountLabel(effLive.usage)}
                </span>)}
            </span>
          )}
          <button type="button" className="sm" aria-pressed={outlineOpen}
            title="Text outline of the graph (⌘O)" onClick={() => setOutlineOpen((v) => !v)}>Outline</button>
          {isMobile && (
            <div className="segmented phone-switch" role="group" aria-label="Phone view">
              <button type="button" className={phoneView === "canvas" ? "active" : ""} aria-pressed={phoneView === "canvas"}
                onClick={() => setPhoneView("canvas")}>Canvas</button>
              <button type="button" className={phoneView === "panel" ? "active" : ""} aria-pressed={phoneView === "panel"}
                onClick={() => setPhoneView("panel")}>{activeTab === "node" ? "Node" : "Architect"}</button>
            </div>
          )}
          {/* Exports live in the palette (>) actions — header keeps only the primary run action. */}
          {isRunning && <button className="sm" aria-label="Stop run" title="Stop the run (completed nodes are kept; Resume continues)"
            onClick={() => void stopRun()}>{stopArmed ? "Stop run? Completed nodes are kept" : "Stop"}</button>}
          {isRunning && <button className="sm" aria-label="Finish run" title="Finish the graph (stop its containers) — Undo available for a few seconds"
            onClick={() => {
              // The undo toast lives in the sidebar body: make sure it is visible before queueing the finish.
              if (isMobile) setDrawerOpen(true);
              else if (collapsed) { collapsedTouched.current = true; setCollapsed(false); }
              if (sidebarFinishRef.current) sidebarFinishRef.current({ projectId, name, title });
              else void paletteFinish().then((m) => { if (m) setError(m); });
            }}>Finish…</button>}
          {!isRunning && !hasLiveRun && !isFinishedRun && !legacy && (
            <span className="run-wrap">
              <button type="button" className="sm" aria-haspopup="dialog" aria-expanded={basePopOpen}
                onClick={() => setBasePopOpen((v) => !v)}>From branch/PR…</button>
              {basePopOpen && (
                <div className="run-pop" role="dialog" aria-label="Start from a branch or pull request">
                  <label>Branch <input className="txt" value={baseBranch} disabled={basePending} placeholder="main"
                    onChange={(e) => setBaseBranch(e.target.value)} /></label>
                  <label>PR <input className="txt" value={basePr} disabled={basePending} placeholder="#123 or URL"
                    onChange={(e) => setBasePr(e.target.value)} /></label>
                  <button type="button" className="sm primary" disabled={basePending}
                    onClick={() => void startFromBase()}>{basePending ? "Starting…" : "Start run"}</button>
                </div>
              )}
            </span>
          )}
          <span className="run-wrap" ref={runWrapRef}>
            <button ref={runBtnRef} className={"sm run-btn" + (isRunning ? "" : " primary")}
              aria-label={primaryRunAria}
              aria-haspopup={runNoModel ? "dialog" : undefined} aria-expanded={runNoModel ? runHintOpen : undefined}
              onClick={() => {
                if (runNoModel) { setRunHintOpen((v) => !v); return; }
                if (isFinishedRun) { void paletteReopen().then((m) => { if (m) setError(m); }); return; }
                void toggleRun();
              }}
              disabled={offline || !!legacy || !graph.nodes.length}
              title={offline ? "Offline" : legacy ?? undefined}>
              {isRunning ? <><Icon.Pause /><span className="run-label">Pause</span></> : isFinishedRun ? <><Icon.Reopen /><span className="run-label">Reopen run</span></> : <><Icon.Play /><span className="run-label">{primaryRunLabel}</span></>}
            </button>
            {showRunHint && (
              <div className="run-pop" role="dialog" aria-label="No model connected">
                <span>Connect a model to run this graph.</span>
                <button type="button" className="sm primary" autoFocus
                  onClick={() => { setRunHintOpen(false); openSettings("models", runBtnRef.current); }}>
                  Connect in Settings → Models
                </button>
              </div>
            )}
          </span>
        </header>
        {errorBar}
        {isSampleGraph && (
          <div className="sample-banner" role="note">
            <span>This is a sample. Nothing runs until you create your own.</span>
            <button type="button" className="sm primary" onClick={() => { setSampleSession(null); startDraft(projectId); }}>New graph from a goal</button>
          </div>
        )}
        <Workspace phoneView={phoneView}
          canvas={outlineOpen ? (
            <GraphOutline key={projectId + graph.name} graph={graph} statuses={outlineStatuses} attention={attention}
              selectedId={sel.type === "node" ? sel.id : null}
              onSelect={(id) => select({ type: "node", id })} />
          ) : <ReactFlowProvider key={projectId + graph.name}>
            <FlowCapture target={flowRef} />
            <Canvas graph={graph} statuses={statuses} selection={sel} onSelect={select}
              referencedIds={referencedIds.filter((id) => graph.nodes.some((n) => n.id === id))} onToggleRef={toggleRef}
              onSetRefs={setRefs} graphKey={curKey ?? undefined}
              live={effLive} attention={attention} legacy={legacy}
              minimapPref={minimapPref} showEdgeLabels={edgeLabelPref === "on"} sidebarCollapsed={collapsed} sharedFitPaddingRef={fitPaddingRef}
              diff={proposal && graphDiff ? { current: graph, proposalGraph: proposal.graph, diff: graphDiff } : null}
              mode={proposal ? canvasMode : "current"} onModeChange={setCanvasMode} />
          </ReactFlowProvider>}
          panel={panel} />
      </div>
    );
  }

  return (
    <>
      <h1 className="sr-only">Graphview{title ? ` — ${title}` : ""}</h1>
      <div className="sr-only" aria-live="polite" aria-atomic="true">{announcement}</div>
      {toast && (
        <div className="finish-toast" role="status" style={{ position: "fixed", left: 16, bottom: 16, zIndex: 60, maxWidth: 360, margin: 0 }}>
          <span>{toast.msg}</span>
          <button type="button" className="sm" onClick={() => { const run = toast.action.run; dismissToast(); void run(); }}>{toast.action.label}</button>
          <button type="button" className="iconbtn" aria-label="Dismiss" title="Dismiss" onClick={dismissToast}>×</button>
        </div>
      )}
      <div className={"sb-wrap" + (sbResizing ? " sb-resizing" : "")} style={{ "--sb-w": `${sbWidth}px` } as CSSProperties}>{sidebar}</div>
      {sbHandle}
      {drawerVisible(isMobile, drawerOpen) && (
        <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
      )}
      {content}
      {notifierReady && (
        <Notifier key={pollKey} snapshots={snapshots} onOpen={(k) => openFromNotificationRef.current(k)} />
      )}
      {fleetOpen && <FleetInbox items={fleetItems ?? []} actions={fleetActions} />}
      {settingsOpen && <SettingsDialog projectId={projectId} initialTab={settingsTab} invoker={settingsInvoker} focusAccount={settingsFocusAccount} scrollToId={settingsScrollTo} onClose={closeSettings}
        onViewPrefChange={(kind, value) => {
          if (kind === "minimap") setMinimapPref(value);
          else setEdgeLabelPref(value === "off" ? "off" : "on");
        }} />}
      {connectOpen && (
        <ConnectModelSheet
          onClose={closeConnect}
          onProvider={openProviderFromSheet}
          onCustom={(invoker) => openSettings("endpoints", invoker)} />
      )}
      {libraryOpen && (
        <LibraryDialog
          projectId={draft?.projectId ?? projectId ?? projects.find((p) => !p.missing)?.id ?? null}
          projectName={projects.find((p) => p.id === (draft?.projectId ?? projectId))?.name}
          hasGraphs={hasAnyGraph}
          onClose={() => setLibraryOpen(false)}
          onUseTemplate={useLibraryTemplate}
          insertDisabledReason={
            draft ? "Open a saved graph to insert a part."
            : !graph || !name ? "Open a graph to insert this part."
            : legacy ? "This legacy graph can't be edited."
            : effLive?.status === "running" ? "Pause the run to insert a part."
            : ""}
          onInsertPart={async (part) => {
            if (!client || !name || !graph) return ["Open a graph to insert this part."];
            const taken = new Set(graph.nodes.map((n) => n.id));
            const remap = new Map<string, string>();
            const nodes = part.nodes.map((n) => {
              let id = `${part.name}-${n.id}`;
              for (let i = 2; taken.has(id); i++) id = `${part.name}-${n.id}-${i}`;
              taken.add(id); remap.set(n.id, id);
              return { ...structuredClone(n), id };
            });
            const edges = part.edges.map((e) => ({ ...e, from: remap.get(e.from) ?? e.from, to: remap.get(e.to) ?? e.to }));
            const checked = validateGraph({ ...graph, nodes: [...graph.nodes, ...nodes], edges: [...graph.edges, ...edges] });
            if (!checked.ok) return checked.errors;
            try { await client.putGraph(graph.name, checked.graph); }
            catch (e) { return e instanceof ApiError ? e.errors.map(humanError) : [humanError(e)]; }
            await refresh();
            announce(`Inserted "${part.title}" into ${title || graph.name}`);
            return [];
          }}
          currentGraph={!draft && graph && name && graph.name === name ? graph : null}
          currentGraphTitle={title || name || undefined}
          onOpenGraph={(pid, graphName) => { setLibraryOpen(false); openGraph(pid, graphName); }}
          onAnnounce={announce} />
      )}
      {shortcutsOpen && <ShortcutsDialog onClose={() => setShortcutsOpen(false)} />}
      {paletteOpen && (
        <Palette onClose={() => setPaletteOpen(false)}
          projects={projects} graphsByProject={mergedGraphs}
          nodes={draft ? [] : (graph?.nodes ?? [])}
          actions={paletteActions}
          onOpenGraph={paletteOpenGraph}
          onSelectNode={paletteSelectNode}
          currentGraphKey={curKey}
          currentGraphTitle={title || name || undefined}
          nodeStatuses={statuses} />
      )}
    </>
  );
}
