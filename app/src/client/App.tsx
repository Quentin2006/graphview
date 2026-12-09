import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { maxAttemptRaiseIds, needsUser, type LiveRunState } from "../shared/runstate.ts";
import { isHeldStatus, ST, type RunNodeStatus } from "./status.ts";
import { graphTitle } from "../shared/graphTitle.ts";
import { openGraphState, startDraftState } from "./draft.ts";
import { api, ApiError, projectApi, type GraphData, type GraphSummary, type ProjectSummary } from "./api.ts";
import { Canvas, type CanvasMode, type Selection } from "./Canvas.tsx";
import { buildPlanDiagramHtml } from "./PlanDiagram.tsx";
import { diffCountsText } from "./proposalDiff.ts";
import { diffGraph } from "../shared/graphdiff.ts";
import { ProposalDiff } from "./ProposalDiff.tsx";
import {
  disableNotifications, enableNotifications, getNotifyPrefs, notifyPermission, updateTabAttention, useNotifier,
  type GraphSnapshot, type NotifyPermission,
} from "./notifications.ts";
import { ArchitectPanel, NewGraphPanel, NodePanel, PanelTabs, type PanelTab } from "./Panels.tsx";
import { drawerVisible, phoneViewAfterSelect, useIsMobile, type PhoneView } from "./mobile.ts";
import { SettingsDialog } from "./SettingsDialog.tsx";
import { Icon, Sidebar, type ActivityRow, type NotifyState } from "./Sidebar.tsx";
import { Palette, type PaletteAction } from "./Palette.tsx";
import { usageAmountLabel, usageTitle } from "./kinds.ts";
import { searchGraphs, splitFlatGraphs } from "./sidebarOrder.ts";

const LS_CURRENT = "graphview:current";
const LS_PANEL_W = "graphview:panel-w";
const LS_SB_W = "graphview:sidebar-w";
const LS_SIDEBAR = "graphview:sidebar-collapsed";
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

interface Current { projectId: string; name: string | null }

/** Count raised nodes even if there is no corresponding inbox item in the snapshot. */
function countRunAttention(run: LiveRunState | null): number {
  if (!run) return 0;
  const open = run.inbox.filter((i) => !i.resolved);
  // A raise the Architect is still handling does not need the user yet.
  const represented = new Set(open.map((i) => i.node));
  return open.filter(needsUser).length + Object.entries(run.nodes).filter(([id, n]) => isHeldStatus(n.status) && !represented.has(id)).length;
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
  const [pref, setPref] = useState(() => {
    const n = Number(lsGet(LS_PANEL_W));
    return Number.isFinite(n) && n > 0 ? n : PANEL_DEFAULT;
  });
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

  useEffect(() => { if (!resizing) lsSet(LS_PANEL_W, String(pref)); }, [pref, resizing]);

  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, w: width };
    setResizing(true);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) setPref(clamp(d.w + d.x - e.clientX));
  };
  const up = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setResizing(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowLeft") { e.preventDefault(); setPref(clamp(width + step)); }
    else if (e.key === "ArrowRight") { e.preventDefault(); setPref(clamp(width - step)); }
  };

  return (
    <main ref={mainRef} className={(resizing ? "resizing " : "") + "phone-" + phoneView} style={{ "--panel-w": `${width}px` } as CSSProperties}>
      {canvas}
      <div className="resizer" role="separator" aria-orientation="vertical" aria-label="Resize panel" tabIndex={0}
        aria-valuenow={width} aria-valuemin={PANEL_MIN} aria-valuemax={max} title="Drag to resize (double-click to reset)"
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onKeyDown={key}
        onDoubleClick={() => setPref(PANEL_DEFAULT)} />
      {panel}
    </main>
  );
}

/** Renders nothing; mounts the notifier only once the first full load is done (the first diff is a silent baseline). */
function Notifier({ snapshots, onOpen }: { snapshots: GraphSnapshot[]; onOpen: (key: string) => void }) {
  useNotifier(snapshots, onOpen);
  return null;
}

export function App() {
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [projectsLoaded, setProjectsLoaded] = useState(false);
  const [current, setCurrent] = useState<Current | null>(null);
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
  const [referencedIds, setReferencedIds] = useState<string[]>([]);
  const toggleRef = (id: string) => {
    // Belt-and-braces vs Canvas: proposed-only ids are filtered from chips/canvas, so never strand them in referencedIds.
    if (!data?.graph.nodes.some((n) => n.id === id)) return;
    setReferencedIds((prev) => prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]);
  };
  const setRefs = useCallback((ids: string[]) => setReferencedIds(ids), []);
  const [error, setError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** Canvas view when a proposal is pending. */
  const [canvasMode, setCanvasMode] = useState<CanvasMode>("current");
  const [seenProposalKey, setSeenProposalKey] = useState<string | null>(null);
  const isMobile = useIsMobile();
  /** Phone only: the sidebar drawer, and which half (canvas / panel) fills the screen. */
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [phoneView, setPhoneView] = useState<PhoneView>("canvas");
  const [collapsed, setCollapsed] = useState(() => {
    const saved = lsGet(LS_SIDEBAR);
    if (saved === "1" || saved === "0") return saved === "1";
    return typeof window !== "undefined" && window.innerWidth < 900;
  });
  // Expanded sidebar width (--sb-w on .sb-wrap), mirroring Workspace's right-panel preference.
  const clampSb = (w: number) => Math.round(Math.max(SB_MIN, Math.min(SB_MAX, w)));
  const [sbPref, setSbPref] = useState(() => {
    const n = Number(lsGet(LS_SB_W));
    return Number.isFinite(n) && n > 0 ? n : SB_DEFAULT;
  });
  const [sbResizing, setSbResizing] = useState(false);
  const sbDrag = useRef<{ x: number; w: number } | null>(null);
  const sbWidth = clampSb(sbPref);
  useEffect(() => { if (!sbResizing) lsSet(LS_SB_W, String(sbPref)); }, [sbPref, sbResizing]);
  const sbDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    sbDrag.current = { x: e.clientX, w: sbWidth };
    setSbResizing(true);
  };
  const sbMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = sbDrag.current;
    if (d) setSbPref(clampSb(d.w + e.clientX - d.x));
  };
  const sbUp = (e: PointerEvent<HTMLDivElement>) => {
    if (!sbDrag.current) return;
    sbDrag.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    setSbResizing(false);
  };
  const sbKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 48 : 16;
    if (e.key === "ArrowRight") { e.preventDefault(); setSbPref(clampSb(sbWidth + step)); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); setSbPref(clampSb(sbWidth - step)); }
  };
  const [notifyOn, setNotifyOn] = useState(() => getNotifyPrefs().enabled);
  const [notifyPerm, setNotifyPerm] = useState<NotifyPermission>(() => notifyPermission());
  const [notifyHint, setNotifyHint] = useState("");

  const projectId = current?.projectId ?? null;
  const name = current?.name ?? null;
  const client = useMemo(() => (projectId ? projectApi(projectId) : null), [projectId]);
  const curKey = projectId && name ? `${projectId}/${name}` : null;
  const curKeyRef = useRef(curKey);
  curKeyRef.current = curKey;
  const notifyActive = notifyOn && notifyPerm === "granted";
  const notifyActiveRef = useRef(notifyActive);
  notifyActiveRef.current = notifyActive;
  const projectsLastFetch = useRef(0);
  /** Sequence token: bumped by each projects fetch and each optimistic add/remove; a fetch applies only if unchanged since it started. */
  const projectsSeq = useRef(0);
  const liveStaleRef = useRef(liveStale);
  liveStaleRef.current = liveStale;

  // Projects + restore the last selection.
  useEffect(() => {
    projectsLastFetch.current = Date.now();
    api.projects().then((list) => {
      setProjects(list);
      const saved = lsJson<Current | null>(LS_CURRENT, null);
      const savedProject = saved ? list.find((p) => p.id === saved.projectId && !p.missing) : undefined;
      const pick = savedProject ?? list.find((p) => p.isDefault && !p.missing) ?? list.find((p) => !p.missing) ?? list[0];
      // A saved graph that no longer exists is handled by the 404 path of the graph loader.
      if (pick) setCurrent({ projectId: pick.id, name: savedProject && saved && typeof saved.name === "string" ? saved.name : null });
      else setError("no projects available");
      setProjectsLoaded(true);
    }).catch((e) => setError(String(e)));
  }, []);

  useEffect(() => { if (current) lsSet(LS_CURRENT, JSON.stringify(current)); }, [current]);
  useEffect(() => { lsSet(LS_SIDEBAR, collapsed ? "1" : "0"); }, [collapsed]);

  // Ctrl/Cmd+B toggles the sidebar. Only contenteditable would give it another meaning (bold).
  // Skipped while the settings modal is open (⌘K/⌘1-9 already guard on it).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "b") return;
      if (settingsOpen) return;
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable) return;
      e.preventDefault();
      setCollapsed((c) => !c);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [settingsOpen]);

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
      if (graphRequests.current.get(id) === request) setGraphsByProject((m) => ({ ...m, [id]: list }));
    } catch { /* keep the previous list; the next poll retries */ }
  }, []);

  // Re-fetch projects so externally moved/added folders appear; failures keep the previous list.
  // A response is dropped if an optimistic add/remove (or a newer fetch) bumped the sequence while it was in flight.
  const refreshProjects = useCallback(async () => {
    const now = Date.now();
    if (now - projectsLastFetch.current < 4000) return;
    projectsLastFetch.current = now;
    const seq = ++projectsSeq.current;
    try {
      const list = await api.projects();
      if (seq !== projectsSeq.current) return;
      setProjects(list);
      setProjectsLoaded(true);
    } catch { /* keep the previous list; the next poll/focus retries */ }
  }, []);

  const refresh = useCallback(async () => {
    if (!name || !client) return;
    const key = curKeyRef.current;
    try {
      const d = await client.graph(name);
      if (key === curKeyRef.current) setData(d);
    }
    catch (e) { setError(String(e)); }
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
  useEffect(() => {
    if (draft || !projectId || name || !activeGraphs?.length) return;
    setCurrent({ projectId, name: activeGraphs[0]!.name });
  }, [draft, projectId, name, activeGraphs]);

  useEffect(() => {
    if (!name || !client) return;
    const ctl = new AbortController();
    setLive(null);
    setLiveStale(false);
    client.graph(name, ctl.signal).then(setData).catch((e) => {
      if (ctl.signal.aborted) return;
      if (e instanceof ApiError && e.status === 404 && projectId) {
        // Deleted elsewhere: drop it from the (possibly stale) list so the first-graph effect cannot reopen it.
        setGraphsByProject((m) => ({ ...m, [projectId]: m[projectId]?.filter((g) => g.name !== name) }));
        setCurrent({ projectId, name: null });
        void refreshProjectGraphs(projectId);
      } else setError(String(e));
    });
    return () => ctl.abort();
  }, [client, name, projectId, refreshProjectGraphs]);

  useEffect(() => {
    if (!name || !client || !data?.live) return;
    const es = new EventSource(client.runStream(name));
    es.addEventListener("state", (e) => {
      try {
        setLive(JSON.parse((e as MessageEvent).data) as LiveRunState | null);
        setLiveStale(false);
      } catch { /* malformed frame: ignore, keep previous live */ }
    });
    es.addEventListener("error", () => setLiveStale(true));
    return () => es.close();
  }, [client, name, Boolean(data?.live), esRetry]);

  // Referenced ids belong to one graph: clear on switch, and prune ids deleted from it.
  useEffect(() => { setReferencedIds([]); }, [curKey]);
  useEffect(() => {
    if (!data) return;
    if (sel.type === "node" && !data.graph.nodes.some((n) => n.id === sel.id)) { setSel({ type: "architect" }); setPanelTab("chat"); }
    setReferencedIds((prev) => {
      const next = prev.filter((id) => data.graph.nodes.some((n) => n.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [data, sel]);

  const select = (s: Selection) => {
    setSel(s);
    setPanelTab(s.type === "node" ? "node" : "chat");
    setPhoneView((v) => phoneViewAfterSelect(v, s.type === "node"));
  };
  const applyReset = useCallback((r: ReturnType<typeof startDraftState>["reset"]) => {
    setData(r.data); setLive(r.live); setLiveStale(false); setSel(r.selection); setError(r.error);
    setCanvasMode(r.canvasMode); setSeenProposalKey(r.seenProposalKey);
    setPanelTab(r.selection.type === "node" ? "node" : "chat");
  }, []);
  const openGraph = (pid: string, graphName: string | null) => {
    setDraft(null);
    setDrawerOpen(false);
    setPhoneView("canvas");
    const next = openGraphState(current, pid, graphName);
    setCurrent(next.current);
    if (next.reset) applyReset(next.reset);
  };
  const startDraft = useCallback((pid: string) => {
    const next = startDraftState(current, draft, pid);
    setDraft(next.draft);
    setCurrent(next.current);
    applyReset(next.reset);
  }, [current, draft, applyReset]);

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
      setData(null); setLive(null); setSel({ type: "architect" }); setPanelTab("chat");
    }
    void refreshProjectGraphs(pid);
  };

  const graphStatusChanged = (pid: string, graphName: string, status: string) => {
    setGraphsByProject((m) => ({ ...m, [pid]: m[pid]?.map((g) => g.name === graphName ? { ...g, status } : g) }));
    void refreshProjectGraphs(pid);
  };

  // ---- derived view state ----
  const graph = data?.graph;
  const legacy = data?.legacy ?? activeGraphs?.find((g) => g.name === name)?.legacy;
  const title = name ? graphTitle(name, data?.title ?? activeGraphs?.find((g) => g.name === name)?.title) : "";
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

  // While SSE is stale, `live` is frozen: read statuses/panels/run state from the polled snapshot (data.live, restocked by the poll above).
  const effLive = liveStale ? (data?.live ?? null) : live;
  // Run/pause + finish/reopen for the header button and the ⌘K palette. Finish/reopen
  // mirror the sidebar row calls (finish keeps the server unsaved-work guard; the
  // sidebar's force-after-refusal confirm flow is not replicated in the palette).
  const toggleRun = async () => {
    if (legacy || !client || !name) return;
    try {
      if (effLive?.status === "running") await client.pause(name); else await client.run(name);
      await refresh();
    } catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
  };
  const finishCurrent = async () => {
    if (!client || !name || !projectId) return;
    try {
      await client.finishGraph(name);
      graphStatusChanged(projectId, name, "finished");
      await refresh();
    } catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
  };
  const reopenCurrent = async () => {
    if (!client || !name || !projectId) return;
    try {
      const { status } = await client.reopenGraph(name);
      graphStatusChanged(projectId, name, status);
      await refresh();
    } catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
  };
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
      a.download = `${graph.name.replace(/[/\\]/g, "-") || "graph"}-plan.html`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (e) {
      setError(`Export HTML failed: ${(e as Error).message}`);
    }
  };
  const statuses: Record<string, RunNodeStatus> = graph
    ? Object.fromEntries(graph.nodes.map((n) => [n.id, effLive?.nodes[n.id]?.status ?? "waiting"]))
    : NO_STATUSES;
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
  const skillCount = data?.skillProposals?.length ?? 0;
  const proposalRows: ActivityRow[] = graph && proposal ? [{
    key: "proposal", group: "proposal", title: "Architect proposal",
    text: `v${proposal.graph.version} · ${graphDiff ? diffCountsText(graphDiff) : `${proposal.graph.nodes.length} nodes`}: review it`, badge: (proposal ? 1 : 0) + skillCount,
    selected: sel.type === "architect", onClick: () => { select({ type: "architect" }); if (graphDiff) setCanvasMode("proposed"); },
  }] : [];
  if (skillCount) proposalRows.push({
    key: "skill-proposals", group: "proposal", title: "Skill proposals",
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
        for (const n of Object.values(live.nodes)) counts[n.status] = (counts[n.status] ?? 0) + 1;
        return {
          // Finish/Reopen updates the list immediately; SSE may still show the opposite status.
          ...g, status: g.status === "finished" || live.status === "finished" ? g.status : live.status,
          counts: Object.keys(counts).length ? counts : g.counts,
          maxAttemptRaises: g.legacy || data.legacy ? [] : maxAttemptRaiseIds(live),
          userItems: g.legacy || data.legacy ? [] : live.inbox.filter(needsUser).map((i) => ({ id: i.id, node: i.node, reason: i.reason, text: i.text })),
          actions: (live.actions ?? []).slice(-10).map((a) => ({ id: a.id, tool: a.tool, title: a.title, reasoning: a.reasoning })),
          needYou: g.legacy || data.legacy ? 0 : countRunAttention(live) + (data.proposal ? 1 : 0) + (data.skillProposals?.length ?? 0),
        };
      });
    }
    return out;
  }, [graphsByProject, live, liveStale, data, curKey]);

  // ⌘K palette actions, from handlers/data already in App (no new fetches).
  const paletteActions: PaletteAction[] = [];
  const newGraphPid = projectId ?? projects.find((p) => !p.missing)?.id;
  if (newGraphPid) paletteActions.push({
    id: "new-graph", label: "New graph", hint: projects.find((p) => p.id === newGraphPid)?.name,
    run: () => { setDrawerOpen(false); startDraft(newGraphPid); },
  });
  paletteActions.push({ id: "settings", label: "Settings", run: () => setSettingsOpen(true) });
  if (!draft && client && name && graph && !legacy) {
    if (graph.nodes.length) paletteActions.push({
      id: "run-toggle",
      label: effLive?.status === "running" ? "Pause run" : effLive ? "Resume run" : "Run graph",
      run: () => void toggleRun(),
    });
    const curSummary = mergedGraphs[projectId!]?.find((g) => g.name === name);
    if (curSummary?.status === "finished") {
      paletteActions.push({ id: "reopen", label: "Reopen graph", run: () => void reopenCurrent() });
    } else {
      paletteActions.push({ id: "finish", label: "Finish graph", run: () => void finishCurrent() });
    }
  }

  // Ctrl/Cmd+K toggles the palette; Ctrl/Cmd+1-9 opens the nth graph in visible sidebar
  // order (search results while searching, else pinned->main->snoozed->settled as shown).
  // Stricter guard than Ctrl/Cmd+B/N (contenteditable-only, kept as-is there): form
  // fields keep their meaning here. Keys pressed inside sandboxed iframe previews
  // never reach this listener — unfixable from the parent.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
      const t = e.target as HTMLElement | null;
      const inForm = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable);
      if (e.key.toLowerCase() === "k") {
        // Toggle-off first: with the palette open its input has focus, so the form guard must not block closing.
        if (paletteOpen) { e.preventDefault(); setPaletteOpen(false); return; }
        if (settingsOpen || inForm) return;
        e.preventDefault();
        setPaletteOpen(true);
      } else if (/^[1-9]$/.test(e.key)) {
        if (paletteOpen || settingsOpen || inForm) return;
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
        const entry = visible[Number(e.key) - 1];
        if (!entry) return;
        e.preventDefault();
        openGraph(entry.project.id, entry.graph.name);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [openGraph, paletteOpen, projects, query, settingsOpen, mergedGraphs]);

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
  useEffect(() => {
    const need = snapshots.reduce((sum, g) => sum + g.needYou, 0);
    const failed = snapshots.reduce((sum, g) => sum + g.failed, 0);
    updateTabAttention(need, failed, title);
  }, [snapshots, title]);
  const polledIds = pollKey ? pollKey.split("|") : [];
  const notifierReady = projectsLoaded && polledIds.length > 0 && polledIds.every((id) => graphsByProject[id] !== undefined);

  // Open a graph from a notification, then select what needs attention once it has loaded.
  const pendingFocus = useRef<string | null>(null);
  const openFromNotification = useCallback((key: string) => {
    const cut = key.lastIndexOf("/");
    if (cut < 0) return;
    pendingFocus.current = key;
    openGraph(key.slice(0, cut), key.slice(cut + 1));
    setSettingsOpen(false);
  }, [projectId, name]); // eslint-disable-line react-hooks/exhaustive-deps
  const openFromNotificationRef = useRef(openFromNotification);
  openFromNotificationRef.current = openFromNotification;
  useEffect(() => {
    if (!pendingFocus.current || pendingFocus.current !== curKey || !data || (data.live && !effLive)) return;
    pendingFocus.current = null;
    const target = data.graph.nodes.find((n) => attention[n.id]) ?? data.graph.nodes.find((n) => statuses[n.id] === "failed");
    setSel(target ? { type: "node", id: target.id } : { type: "architect" });
    setPanelTab(target ? "node" : "chat");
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
  const sidebar = (
    <Sidebar drawer={isMobile} drawerOpen={drawerVisible(isMobile, drawerOpen)} onClose={() => setDrawerOpen(false)}
      projects={projects} graphsByProject={mergedGraphs} current={current} query={query} onQueryChange={setQuery}
      onOpen={openGraph} onProjectAdded={projectAdded} onProjectRemoved={projectRemoved}
      onGraphDeleted={graphDeleted} onNewGraph={(pid) => { setDrawerOpen(false); startDraft(pid); }} onGraphStatusChanged={graphStatusChanged}
      activity={graph && !draft ? { graph: curKey ?? graph.name, title, rows: activityRows, done: doneRows } : null}
      collapsed={isMobile ? false : collapsed} onToggleCollapsed={() => setCollapsed((c) => !c)} railAlert={railAlert}
      onOpenSettings={() => { setDrawerOpen(false); setSettingsOpen(true); }}
      notify={{ state: notifyState, hint: notifyHintShown, onToggle: () => void toggleNotify() }} />
  );

  // Drag handle on the sidebar's right edge (expanded desktop only; the phone drawer is fixed-width).
  const sbHandle = !isMobile && !collapsed && (
    <div className={"resizer sb-resizer" + (sbResizing ? " resizing" : "")} role="separator" aria-orientation="vertical" aria-label="Resize sidebar" tabIndex={0}
      aria-valuenow={sbWidth} aria-valuemin={SB_MIN} aria-valuemax={SB_MAX} title="Drag to resize (double-click to reset)"
      onPointerDown={sbDown} onPointerMove={sbMove} onPointerUp={sbUp} onPointerCancel={sbUp} onKeyDown={sbKey}
      onDoubleClick={() => setSbPref(SB_DEFAULT)} />
  );

  const errorBar = error && (
    <div className="errors" style={{ margin: 12, cursor: "pointer" }} title="Click to dismiss" onClick={() => setError("")}>{error}</div>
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

  // Phone top bar: opens the drawer. Shown in every state so the sidebar is always reachable.
  const menuButton = isMobile && (
    <button className="iconbtn menu-btn" aria-label="Open sidebar" title="Projects and graphs"
      aria-expanded={drawerOpen} onClick={() => setDrawerOpen(true)}><Icon.Menu /></button>
  );

  let content;
  if (!projectsLoaded && !error) content = empty("Loading…", "");
  else if (draft && projects.some((p) => p.id === draft.projectId)) {
    const dClient = projectApi(draft.projectId);
    const dName = projects.find((p) => p.id === draft.projectId)?.name ?? draft.projectId;
    content = (
      <div className="maincol">
        <header>
          {menuButton}
          <div className="crumb">
            <span className="proj" title="project">{dName}</span>
            <span className="sep">/</span>
            <b>New graph</b>
          </div>
        </header>
        {errorBar}
        <main>
          <NewGraphPanel key={draft.projectId + draft.n} full client={dClient}
            onCreated={(created) => graphCreated(draft.projectId, created)}
            onCreatedAndDraft={() => graphCreatedAndDraft(draft.projectId)} />
        </main>
      </div>
    );
  }
  else if (!client || !projectId) content = empty("No project", "Add a project folder from the sidebar.");
  else if (!name) {
    content = activeGraphs === undefined && !error
      ? empty("Loading graphs…", "")
      : empty("No graph open", activeGraphs?.length ? "Pick a graph from the sidebar, or start a new one." : "Start your first graph.",
        newGraphButton);
  } else if (!data || !graph) content = empty(error ? "Could not load" : "Loading…", title,
    error ? newGraphButton : undefined);
  else {
    const running = Object.values(statuses).filter((s) => s === "running").length;
    const isRunning = effLive?.status === "running";
    // Live state, falling back to the initial snapshot (data.live) before the SSE stream connects.
    const graphRunning = (effLive ?? data.live)?.status === "running";
    const projectName = projects.find((p) => p.id === projectId)?.name ?? projectId;
    const waiting = legacy ? 0 : countRunAttention(effLive) + (proposal ? 1 : 0) + skillCount;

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
          <PanelTabs tab={activeTab} hasNode={!!nodeForPanel} onChange={setPanelTab} />
          {activeTab === "node" && nodeForPanel ? (
            <NodePanel key={projectId + graph.name + nodeForPanel.id} client={client} graph={graph} node={nodeForPanel} readOnly={!!legacy} graphRunning={graphRunning} status={statuses[nodeForPanel.id]!}
              live={effLive?.nodes[nodeForPanel.id] ?? null} graphPr={effLive?.graphPr} inbox={inbox.filter((i) => i.node === nodeForPanel.id)}
              onAction={() => void refresh()} onBack={() => select({ type: "architect" })} />
          ) : (
            <ArchitectPanel key={projectId + graph.name} client={client} graph={graph} readOnly={!!legacy} proposal={proposal ?? null}
              actions={effLive?.actions ?? []} raises={inbox.filter((i) => i.kind === "raise" && i.to === "architect")}
              skillProposals={data.skillProposals ?? []}
              hasArchitect={data.architect !== false} architectModel={data.architectModel || graph.defaultModel}
              referencedNodes={referencedIds.flatMap((id) => { const n = graph.nodes.find((x) => x.id === id); return n ? [{ id: n.id, title: n.title }] : []; })}
              onRemoveReferenced={(id) => setReferencedIds((prev) => prev.filter((x) => x !== id))}
              onClearReferenced={() => setReferencedIds([])}
              onRefresh={() => void refresh()}
              onReview={graphDiff ? () => setCanvasMode("proposed") : undefined}
              onApprove={async () => { await client.approve(graph.name); setCanvasMode("current"); setSeenProposalKey(null); await refresh(); }}
              onDiscard={async () => { await client.discard(graph.name); setCanvasMode("current"); setSeenProposalKey(null); await refresh(); }} />
          )}
        </div>
      );
    }

    content = (
      <div className="maincol">
        <header>
          {menuButton}
          <div className="crumb">
            <span className="proj" title="project">{projectName}</span>
            <span className="sep">/</span>
            <b title={graph.goal || title}>{title}</b>
          </div>
          <span className="spacer" />
          <span className={"runstat " + (effLive?.status ?? "idle")} title="nodes run in the project folder; review with git diff">
            {effLive ? `${effLive.status} · ${running} running` : "not run yet"}
            {effLive?.usage && usageAmountLabel(effLive.usage) && (
              <span title={usageTitle(effLive.usage)}
                style={effLive.budget === "warn" ? { color: "var(--attention)" } : effLive.budget === "stop" ? { color: "var(--failed)" } : undefined}>
                · {usageAmountLabel(effLive.usage)}
              </span>)}
          </span>
          {waiting > 0 && <span className="waiting-note"><span className="bang">!</span>{waiting} waiting on you</span>}
          {isMobile && (
            <div className="segmented phone-switch" role="group" aria-label="Phone view">
              <button type="button" className={phoneView === "canvas" ? "active" : ""} aria-pressed={phoneView === "canvas"}
                onClick={() => setPhoneView("canvas")}>Canvas</button>
              <button type="button" className={phoneView === "panel" ? "active" : ""} aria-pressed={phoneView === "panel"}
                onClick={() => setPhoneView("panel")}>{activeTab === "node" ? "Node" : "Chat"}</button>
            </div>
          )}
          <button className="sm" title="Download this graph as a standalone HTML plan" onClick={exportHtml}>Export HTML</button>
          <button className="sm" title="Download this run as a JSON bundle (graph, node status and transcripts; secrets redacted best-effort)" onClick={exportBundle}>Export bundle</button>
          <button className={"sm run-btn" + (isRunning ? "" : " primary")} onClick={() => void toggleRun()} disabled={!!legacy || !graph.nodes.length}>
            {isRunning ? <><Icon.Pause /> Pause</> : <><Icon.Play /> {effLive ? "Resume run" : "Run graph"}</>}
          </button>
        </header>
        {errorBar}
        <Workspace phoneView={phoneView}
          canvas={<ReactFlowProvider key={projectId + graph.name}>
            <Canvas graph={graph} statuses={statuses} selection={sel} onSelect={select}
              referencedIds={referencedIds.filter((id) => graph.nodes.some((n) => n.id === id))} onToggleRef={toggleRef}
              onSetRefs={setRefs} graphKey={curKey ?? undefined}
              live={effLive} attention={attention} legacy={legacy}
              diff={proposal && graphDiff ? { current: graph, proposalGraph: proposal.graph, diff: graphDiff } : null}
              mode={proposal ? canvasMode : "current"} onModeChange={setCanvasMode} />
          </ReactFlowProvider>}
          panel={panel} />
      </div>
    );
  }

  return (
    <>
      <div className={"sb-wrap" + (sbResizing ? " sb-resizing" : "")} style={{ "--sb-w": `${sbWidth}px` } as CSSProperties}>{sidebar}</div>
      {sbHandle}
      {drawerVisible(isMobile, drawerOpen) && (
        <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
      )}
      {content}
      {notifierReady && (
        <Notifier key={pollKey} snapshots={snapshots} onOpen={(k) => openFromNotificationRef.current(k)} />
      )}
      {settingsOpen && <SettingsDialog projectId={projectId} onClose={() => setSettingsOpen(false)} />}
      {paletteOpen && (
        <Palette onClose={() => setPaletteOpen(false)}
          projects={projects} graphsByProject={mergedGraphs}
          nodes={draft ? [] : (graph?.nodes ?? [])}
          actions={paletteActions}
          onOpenGraph={(pid, g) => { setPaletteOpen(false); openGraph(pid, g); }}
          onSelectNode={(id) => { setPaletteOpen(false); select({ type: "node", id }); }} />
      )}
    </>
  );
}
