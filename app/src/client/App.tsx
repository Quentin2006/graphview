import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { maxAttemptRaiseIds, needsUser, type LiveRunState } from "../shared/runstate.ts";
import { isHeldStatus, ST, type RunNodeStatus } from "./status.ts";
import { graphTitle } from "../shared/graphTitle.ts";
import { openGraphState, startDraftState } from "./draft.ts";
import { api, ApiError, projectApi, type GraphData, type GraphSummary, type ProjectSummary } from "./api.ts";
import { Canvas, type CanvasMode, type Selection } from "./Canvas.tsx";
import { diffCountsText } from "./proposalDiff.ts";
import { diffGraph } from "../shared/graphdiff.ts";
import { ProposalDiff } from "./ProposalDiff.tsx";
import {
  disableNotifications, enableNotifications, getNotifyPrefs, notifyPermission, updateTabAttention, useNotifier,
  type GraphSnapshot, type NotifyPermission,
} from "./notifications.ts";
import { ArchitectPanel, NewGraphPanel, NodePanel } from "./Panels.tsx";
import { drawerVisible, phoneViewAfterSelect, useIsMobile, type PhoneView } from "./mobile.ts";
import { SettingsDialog } from "./SettingsDialog.tsx";
import { Icon, Sidebar, type ActivityRow, type NotifyState } from "./Sidebar.tsx";

const LS_CURRENT = "graphview:current";
const LS_EXPANDED = "graphview:expanded";
const LS_PANEL_W = "graphview:panel-w";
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
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => lsJson<Record<string, boolean>>(LS_EXPANDED, {}));
  const [query, setQuery] = useState("");
  const [graphsByProject, setGraphsByProject] = useState<Record<string, GraphSummary[] | undefined>>({});
  const [data, setData] = useState<GraphData | null>(null);
  const [live, setLive] = useState<LiveRunState | null>(null);
  const [sel, setSel] = useState<Selection>({ type: "architect" });
  const [error, setError] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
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

  // Projects + restore the last selection.
  useEffect(() => {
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
  useEffect(() => { lsSet(LS_EXPANDED, JSON.stringify(expanded)); }, [expanded]);
  useEffect(() => { lsSet(LS_SIDEBAR, collapsed ? "1" : "0"); }, [collapsed]);
  // Auto-expand the active project.
  useEffect(() => {
    if (projectId) setExpanded((e) => (e[projectId] ? e : { ...e, [projectId]: true }));
  }, [projectId]);

  // Ctrl/Cmd+B toggles the sidebar. Only contenteditable would give it another meaning (bold).
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== "b") return;
      const t = e.target as HTMLElement | null;
      if (t?.isContentEditable) return;
      e.preventDefault();
      setCollapsed((c) => !c);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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

  // Search also loads graph lists in collapsed projects, through the existing project API.
  const available = projects.filter((p) => !p.missing);
  const watchKey = available.filter((p) => notifyActive || expanded[p.id] || p.id === projectId).map((p) => p.id).join("|");
  const pollKey = !collapsed && query.trim() ? available.map((p) => p.id).join("|") : watchKey;
  useEffect(() => {
    if (!pollKey) return;
    const ids = pollKey.split("|");
    let last = 0;
    const poll = () => {
      const now = Date.now();
      if (document.visibilityState === "hidden" && (!notifyActiveRef.current || now - last < HIDDEN_POLL_MS - 500)) return;
      last = now;
      ids.forEach((id) => void refreshProjectGraphs(id));
    };
    poll();
    const timer = setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", poll); };
  }, [pollKey, refreshProjectGraphs]);

  // No graph open in the active project: open the first one (never while drafting a new graph).
  const activeGraphs = projectId ? graphsByProject[projectId] : undefined;
  useEffect(() => {
    if (draft || !projectId || name || !activeGraphs?.length) return;
    setCurrent({ projectId, name: activeGraphs[0]!.name });
  }, [draft, projectId, name, activeGraphs]);

  const refresh = useCallback(async () => {
    if (!name || !client) return;
    const key = curKeyRef.current;
    try {
      const d = await client.graph(name);
      if (key === curKeyRef.current) setData(d);
    }
    catch (e) { setError(String(e)); }
  }, [client, name]);

  useEffect(() => {
    if (!name || !client) return;
    const ctl = new AbortController();
    setLive(null);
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
    es.addEventListener("state", (e) => setLive(JSON.parse((e as MessageEvent).data) as LiveRunState | null));
    return () => es.close();
  }, [client, name, Boolean(data?.live)]);

  useEffect(() => {
    if (!data) return;
    if (sel.type === "node" && !data.graph.nodes.some((n) => n.id === sel.id)) setSel({ type: "architect" });
  }, [data, sel]);

  const select = (s: Selection) => {
    setSel(s);
    setPhoneView((v) => phoneViewAfterSelect(v, s.type === "node"));
  };
  const applyReset = (r: ReturnType<typeof startDraftState>["reset"]) => {
    setData(r.data); setLive(r.live); setSel(r.selection); setError(r.error);
    setCanvasMode(r.canvasMode); setSeenProposalKey(r.seenProposalKey);
  };
  const openGraph = (pid: string, graphName: string | null) => {
    setDraft(null);
    setDrawerOpen(false);
    setPhoneView("canvas");
    const next = openGraphState(current, pid, graphName);
    setCurrent(next.current);
    if (next.reset) applyReset(next.reset);
  };
  const startDraft = (pid: string) => {
    setExpanded((e) => (e[pid] ? e : { ...e, [pid]: true }));
    const next = startDraftState(current, draft, pid);
    setDraft(next.draft);
    setCurrent(next.current);
    applyReset(next.reset);
  };
  const toggle = (id: string) => setExpanded((e) => ({ ...e, [id]: !e[id] }));
  const projectAdded = (p: ProjectSummary) => {
    setProjects((l) => (l.some((x) => x.id === p.id) ? l : [...l, p]));
    setExpanded((e) => ({ ...e, [p.id]: true }));
  };
  const projectRemoved = (id: string) => {
    const rest = projects.filter((p) => p.id !== id);
    setProjects(rest);
    graphRequests.current.delete(id);
    setGraphsByProject((m) => { const { [id]: _gone, ...others } = m; return others; });
    setExpanded((e) => { const { [id]: _gone, ...others } = e; return others; });
    if (draft?.projectId === id) setDraft(null);
    if (id === projectId) {
      const next = rest.find((p) => p.isDefault) ?? rest[0];
      if (next) openGraph(next.id, null); else setCurrent(null);
    }
  };
  const graphCreated = (pid: string, graphName: string) => {
    setExpanded((e) => ({ ...e, [pid]: true }));
    openGraph(pid, graphName);
    void refreshProjectGraphs(pid);
  };
  const graphDeleted = (pid: string, graphName: string) => {
    const rest = (graphsByProject[pid] ?? []).filter((g) => g.name !== graphName);
    setGraphsByProject((m) => ({ ...m, [pid]: rest }));
    if (pid === projectId && graphName === name) {
      const next = rest[0]?.name ?? null;
      setCurrent({ projectId: pid, name: next });
      setData(null); setLive(null); setSel({ type: "architect" });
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
    } else if (!proposalKey && seenProposalKey) {
      setSeenProposalKey(null);
      setCanvasMode("current");
    }
  }, [proposalKey, seenProposalKey]);

  const graphDiff = useMemo(() => proposal && graph ? diffGraph(graph, proposal.graph) : null, [proposal, graph]);

  const statuses: Record<string, RunNodeStatus> = graph
    ? Object.fromEntries(graph.nodes.map((n) => [n.id, live?.nodes[n.id]?.status ?? "waiting"]))
    : NO_STATUSES;
  const inbox = live?.inbox.filter((i) => !i.resolved) ?? [];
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
        const why = live?.nodes[n.id]?.failure ?? inbox.find((i) => i.node === n.id && i.kind === "failed")?.text ?? "";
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

  // Polled summaries with the open graph's live state merged over them (SSE is faster than the poll).
  const mergedGraphs = useMemo(() => {
    const out: Record<string, GraphSummary[] | undefined> = {};
    for (const [pid, list] of Object.entries(graphsByProject)) {
      out[pid] = list?.map((g) => {
        if (!live || !data || `${pid}/${g.name}` !== curKey) return g;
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
  }, [graphsByProject, live, data, curKey]);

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
  const polledIds = watchKey ? watchKey.split("|") : [];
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
    if (!pendingFocus.current || pendingFocus.current !== curKey || !data || (data.live && !live)) return;
    pendingFocus.current = null;
    const target = data.graph.nodes.find((n) => attention[n.id]) ?? data.graph.nodes.find((n) => statuses[n.id] === "failed");
    setSel(target ? { type: "node", id: target.id } : { type: "architect" });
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
      projects={projects} graphsByProject={mergedGraphs} expanded={expanded} current={current} query={query} onQueryChange={setQuery}
      onToggle={toggle} onOpen={openGraph} onProjectAdded={projectAdded} onProjectRemoved={projectRemoved}
      onGraphDeleted={graphDeleted} onNewGraph={(pid) => { setDrawerOpen(false); startDraft(pid); }} onGraphStatusChanged={graphStatusChanged}
      activity={graph && !draft ? { graph: curKey ?? graph.name, title, rows: activityRows, done: doneRows } : null}
      collapsed={isMobile ? false : collapsed} onToggleCollapsed={() => setCollapsed((c) => !c)} railAlert={railAlert}
      onOpenSettings={() => { setDrawerOpen(false); setSettingsOpen(true); }}
      notify={{ state: notifyState, hint: notifyHintShown, onToggle: () => void toggleNotify() }} />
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
            onCreated={(created) => graphCreated(draft.projectId, created)} />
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
    const isRunning = live?.status === "running";
    const toggleRun = async () => {
      if (legacy) return;
      try {
        if (isRunning) await client.pause(name); else await client.run(name);
        await refresh();
      } catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
    };
    const projectName = projects.find((p) => p.id === projectId)?.name ?? projectId;
    const waiting = legacy ? 0 : countRunAttention(live) + (proposal ? 1 : 0) + skillCount;

    let panel;
    if (graphDiff && canvasMode === "proposed" && sel.type === "node" && proposal) {
      panel = <ProposalDiff key={projectId + graph.name + sel.id + proposal.createdAt}
        current={graph} proposalGraph={proposal.graph} diff={graphDiff} nodeId={sel.id}
        onBack={() => select({ type: "architect" })} />;
    } else if (sel.type === "node" && nodeById(sel.id)) {
      const node = nodeById(sel.id)!;
      panel = <NodePanel key={projectId + graph.name + node.id} client={client} graph={graph} node={node} readOnly={!!legacy} status={statuses[node.id]!}
        live={live?.nodes[node.id] ?? null} graphPr={live?.graphPr} inbox={inbox.filter((i) => i.node === node.id)}
        onAction={() => void refresh()} onBack={() => select({ type: "architect" })} />;
    } else {
      panel = <ArchitectPanel key={projectId + graph.name} client={client} graph={graph} readOnly={!!legacy} proposal={proposal ?? null}
        actions={live?.actions ?? []} raises={inbox.filter((i) => i.kind === "raise" && i.to === "architect")}
        skillProposals={data.skillProposals ?? []}
        hasArchitect={data.architect !== false} architectModel={data.architectModel || graph.defaultModel}
        onRefresh={() => void refresh()}
        onReview={graphDiff ? () => setCanvasMode("proposed") : undefined}
        onApprove={async () => { await client.approve(graph.name); setCanvasMode("current"); setSeenProposalKey(null); await refresh(); }}
        onDiscard={async () => { await client.discard(graph.name); setCanvasMode("current"); setSeenProposalKey(null); await refresh(); }} />;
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
          <span className={"runstat " + (live?.status ?? "idle")} title="nodes run in the project folder; review with git diff">
            {live ? `${live.status} · ${running} running` : "not run yet"}
          </span>
          {waiting > 0 && <span className="waiting-note"><span className="bang">!</span>{waiting} waiting on you</span>}
          {isMobile && (
            <div className="segmented phone-switch" role="group" aria-label="Phone view">
              <button type="button" className={phoneView === "canvas" ? "active" : ""} aria-pressed={phoneView === "canvas"}
                onClick={() => setPhoneView("canvas")}>Canvas</button>
              <button type="button" className={phoneView === "panel" ? "active" : ""} aria-pressed={phoneView === "panel"}
                onClick={() => setPhoneView("panel")}>{sel.type === "node" ? "Node" : "Chat"}</button>
            </div>
          )}
          <button className={"sm run-btn" + (isRunning ? "" : " primary")} onClick={() => void toggleRun()} disabled={!!legacy || !graph.nodes.length}>
            {isRunning ? <><Icon.Pause /> Pause</> : <><Icon.Play /> {live ? "Resume run" : "Run graph"}</>}
          </button>
        </header>
        {errorBar}
        <Workspace phoneView={phoneView}
          canvas={<ReactFlowProvider key={projectId + graph.name}>
            <Canvas graph={graph} statuses={statuses} selection={sel} onSelect={select} live={live} attention={attention} legacy={legacy}
              diff={proposal && graphDiff ? { current: graph, proposalGraph: proposal.graph, diff: graphDiff } : null}
              mode={proposal ? canvasMode : "current"} onModeChange={setCanvasMode} />
          </ReactFlowProvider>}
          panel={panel} />
      </div>
    );
  }

  return (
    <>
      {sidebar}
      {drawerVisible(isMobile, drawerOpen) && (
        <div className="drawer-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />
      )}
      {content}
      {notifierReady && (
        <Notifier key={watchKey} snapshots={snapshots} onOpen={(k) => openFromNotificationRef.current(k)} />
      )}
      {settingsOpen && <SettingsDialog projectId={projectId} onClose={() => setSettingsOpen(false)} />}
    </>
  );
}
