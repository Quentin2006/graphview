import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, humanError, projectApi, type BrowseResult, type GraphSummary, type ProjectSummary } from "./api.ts";
import { finishedCount } from "./status.ts";
import { graphTitle } from "../shared/graphTitle.ts";
import { firstSearchResult, graphStatusKind, isFinishedGraph, isNeverRunGraph, isSnoozedActive, searchGraphs, splitFlatGraphs, type FlatGraphEntry } from "./sidebarOrder.ts";
import { holdEscape } from "./escapeOwnership.ts";
import { historyTime, type NotificationLogEntry } from "./notifications.ts";

/* ---- Inline SVG icons (stroke = currentColor; sized by svg.ic in styles.css) ---- */
const Svg = ({ children }: { children: ReactNode }) => (
  <svg className="ic" viewBox="0 0 16 16" aria-hidden="true">{children}</svg>
);
export const Icon = {
  Logo: () => <Svg><circle cx="3.5" cy="8" r="1.8" /><circle cx="12.5" cy="3.5" r="1.8" /><circle cx="12.5" cy="12.5" r="1.8" /><path d="M5.2 7.2 10.8 4.3M5.2 8.8l5.6 2.9" /></Svg>,
  Chevron: () => <Svg><path d="m6 3.5 4.5 4.5L6 12.5" /></Svg>,
  ChevronDown: () => <Svg><path d="m3.5 6 4.5 4.5L12.5 6" /></Svg>,
  Search: () => <Svg><circle cx="7" cy="7" r="4.4" /><path d="m10.3 10.3 3.2 3.2" /></Svg>,
  Folder: () => <Svg><path d="M1.8 4.6c0-.7.5-1.2 1.2-1.2h3l1.4 1.6H13c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2V4.6Z" /></Svg>,
  Plus: () => <Svg><path d="M8 3v10M3 8h10" /></Svg>,
  SquarePen: () => <Svg><path d="M13.5 3.2c.5.5.5 1.4 0 1.9l-7 7L3.2 13l.9-3.3 7-7c.5-.5 1.4-.5 1.9 0l.5.5Z" /></Svg>,
  FolderPlus: () => <Svg><path d="M1.8 4.6c0-.7.5-1.2 1.2-1.2h3l1.4 1.6H13c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2V4.6Z" /><path d="M8 7.4v3.2M6.4 9h3.2" /></Svg>,
  Trash: () => <Svg><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2c0 .4.4.8.8.8h4.2c.4 0 .8-.4.8-.8l.6-8.2M6.8 7v3.8M9.2 7v3.8" /></Svg>,
  X: () => <Svg><path d="m4 4 8 8M12 4l-8 8" /></Svg>,
  External: () => <Svg><path d="M9.2 2.8H13v3.8M12.8 3.2 7.4 8.6M6.4 4H3.8c-.6 0-1 .4-1 1v7.2c0 .6.4 1 1 1h7.2c.6 0 1-.4 1-1V9.6" /></Svg>,
  Play: () => <Svg><path d="M5 3.2v9.6L12.5 8 5 3.2Z" /></Svg>,
  Pause: () => <Svg><path d="M5.5 3.5v9M10.5 3.5v9" /></Svg>,
  Check: () => <Svg><path d="m3 8.5 3.2 3.2L13 5" /></Svg>,
  Reopen: () => <Svg><path d="M3.5 7.5a4.5 4.5 0 1 1 .8 3.3M3.5 4v3.5H7" /></Svg>,
  Reset: () => <Svg><path d="M3 7.5a4.5 4.5 0 0 1 8.6-1.8M13 8.5a4.5 4.5 0 0 1-8.6 1.8M13 4v3.5h-3M3 12V8.5h3" /></Svg>,
  Up: () => <Svg><path d="M8 13V3.5M4 7l4-3.5L12 7" /></Svg>,
  Home: () => <Svg><path d="M2.5 7.6 8 3l5.5 4.6M4 6.8v5.7c0 .4.3.7.7.7h6.6c.4 0 .7-.3.7-.7V6.8" /></Svg>,
  Gear: () => <Svg><g transform="scale(.6667)" strokeWidth="2.4"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></g></Svg>,
  Pin: () => <Svg><path d="M6 2.8h4l-.4 3.9L12 9.6H9.8v3.9H6.2V9.6H4l2.4-2.9L6 2.8Z" /></Svg>,
  Clock: () => <Svg><circle cx="8" cy="8" r="6.2" /><path d="M8 5.2V8l2 1.4" /></Svg>,
  Bell: () => <Svg><path d="M4 11V7a4 4 0 0 1 8 0v4l1.2 1.5H2.8L4 11ZM6.7 14.3a1.4 1.4 0 0 0 2.6 0" /></Svg>,
  BellOff: () => <Svg><path d="M4 11V7c0-.5.1-1 .3-1.4M6 3.3A4 4 0 0 1 12 7v4l1.2 1.5H5M6.7 14.3a1.4 1.4 0 0 0 2.6 0M2 2l12 12" /></Svg>,
  PanelLeft: () => <Svg><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M6 3v10" /></Svg>,
  Library: () => <Svg><path d="M3.5 2.8v10.4M6.6 2.8v10.4M3.5 13.2h3.1M9.8 4.2l2.7-1.1v8.3L9.8 12.5" /></Svg>,
  Menu: () => <Svg><path d="M2.5 4.5h11M2.5 8h11M2.5 11.5h11" /></Svg>,
  Sparkle: () => <Svg><path d="M8 2.2c.4 2.9 1.9 4.4 4.8 4.8-2.9.4-4.4 1.9-4.8 4.8-.4-2.9-1.9-4.4-4.8-4.8C6.1 6.6 7.6 5.1 8 2.2ZM12.6 11.2c.2 1 .6 1.4 1.6 1.6-1 .2-1.4.6-1.6 1.6-.2-1-.6-1.4-1.6-1.6 1-.2 1.4-.6 1.6-1.6Z" /></Svg>,
  /* Right-side row status icons (T3 set, 16px). */
  CircleAlert: () => <Svg><circle cx="8" cy="8" r="6.2" /><path d="M8 5.1v3.3M8 11.1v.01" /></Svg>,
  CircleCheck: () => <Svg><circle cx="8" cy="8" r="6.2" /><path d="m5.5 8.3 1.8 1.7 3.3-3.7" /></Svg>,
  CircleDashed: () => <Svg><circle cx="8" cy="8" r="6.2" strokeDasharray="2.7 2.5" /></Svg>,
  CircleQuestion: () => <Svg><circle cx="8" cy="8" r="6.2" /><path d="M6.3 6.4c.2-.9 1-1.5 1.8-1.4.9.1 1.5.8 1.5 1.6 0 1.2-1.5 1.5-1.7 2.5M7.9 11.1v.01" /></Svg>,
  CircleDot: () => <Svg><circle cx="8" cy="8" r="6.2" strokeDasharray="1.7 2.4" /><circle cx="8" cy="8" r="1.3" /></Svg>,
};

const errText = (e: unknown) => humanError(e);

/** Tab trap for a confirm box: cycles through its enabled buttons only, never out to the page behind. */
function trapConfirmTab(e: { key: string; shiftKey: boolean; preventDefault: () => void }, box: HTMLElement | null) {
  if (e.key !== "Tab" || !box) return;
  const btns = [...box.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
  if (!btns.length) return;
  e.preventDefault();
  const cur = btns.indexOf(document.activeElement as HTMLButtonElement);
  const next = e.shiftKey
    ? (cur <= 0 ? btns.length - 1 : cur - 1)
    : (cur < 0 || cur === btns.length - 1 ? 0 : cur + 1);
  btns[next]?.focus({ preventScroll: true });
}

/** Snooze options (menu): later today (17:00, or +1h if already past), tomorrow 09:00 (default), next week 09:00. */
const snoozeLaterToday = () => {
  const d = new Date();
  d.setHours(17, 0, 0, 0);
  if (d.getTime() <= Date.now()) d.setTime(Date.now() + 3600_000);
  return d.toISOString();
};
const snoozeUntilTomorrow9 = () => {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
};
const snoozeNextWeek = () => {
  const d = new Date();
  d.setDate(d.getDate() + 7);
  d.setHours(9, 0, 0, 0);
  return d.toISOString();
};

/** Short absolute wake time for a snoozed row's right slot ("Dec 10, 9 AM"). */
const wakeLabel = (iso: string) => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric" });
};

/** Unsaved-work detail returned by Finish / Reset when there is unmerged work. */
type UnsavedItem = { kind: string; name: string; detail: string };

/** One line of the open graph's Activity section. */
export interface ActivityRow {
  key: string;
  group: "failed" | "attention" | "proposal" | "running" | "done";
  /** Full node title (wraps). */
  title: string;
  /** Optional muted detail (question text, failure reason...). */
  text: string;
  /** Optional count pill (e.g. number of pending proposals). */
  badge?: number;
  selected: boolean;
  onClick: () => void;
}

export type NotifyState = "on" | "off" | "blocked";

export interface SidebarProps {
  /** Phone layout: the sidebar is an off-canvas drawer, always expanded, and closed by the close button. */
  drawer?: boolean;
  /** Phone drawer is open (slides in). */
  drawerOpen?: boolean;
  /** Drawer close (phone). Called after the user picks a graph or project action. */
  onClose?: () => void;
  projects: ProjectSummary[];
  /** Graph lists per project id; undefined = not loaded yet. */
  graphsByProject: Record<string, GraphSummary[] | undefined>;
  query: string;
  onQueryChange: (query: string) => void;
  current: { projectId: string; name: string | null } | null;
  onOpen: (projectId: string, graphName: string | null) => void;
  onProjectAdded: (p: ProjectSummary) => void;
  onProjectRemoved: (projectId: string) => void;
  onGraphDeleted: (projectId: string, graphName: string) => void;
  /** Enter the "new graph" draft state for a project. */
  onNewGraph: (projectId: string) => void;
  onGraphStatusChanged: (projectId: string, name: string, status: string) => void;
  /** Open graph's activity; null when no graph is open. `rows` are by urgency, `done` is collapsed by default. */
  activity: { graph: string; title: string; rows: ActivityRow[]; done: ActivityRow[] } | null;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Rail indicator: something failed / needs the user in any graph. */
  railAlert: "failed" | "attention" | null;
  /** Receives the clicked Settings button so the dialog can return focus to it. */
  onOpenSettings: (invoker: HTMLElement) => void;
  /** App polite live-region announcer (pin/snooze outcomes); optional toast action renders an Undo-style button. */
  onAnnounce?: (msg: string, action?: { label: string; run: () => void | Promise<void> }) => void;
  /** Open the ⌘K palette (keyboard only now; no sidebar chip). */
  onOpenPalette?: () => void;
  /** App registers the delayed-finish requester here so the header Finish button reuses the same 5s undo toast. */
  finishRequestRef?: { current: ((req: { projectId: string; name: string; title: string }) => void) | null };
  /** Open the Library (templates + parts) dialog. */
  onOpenLibrary?: () => void;
  /** Open the keyboard-shortcuts dialog (? button in the footer/rail). */
  onOpenShortcuts?: () => void;
  notify: { state: NotifyState; hint: string; onToggle: () => void };
  /** In-app notification center: recent events, unread count, and what the bell popover can do. */
  notifications: {
    entries: NotificationLogEntry[];
    unread: number;
    onRead: () => void;
    onClear: () => void;
    onOpen: (key: string) => void;
  };
  /** Humanized graph-list/projects load failure, when one is known; shown with a Retry button. */
  loadError?: string;
  /** True while projects/graph lists have never loaded (enables the ~6s stalled-loading note). */
  loadingLists?: boolean;
  /** Retry loading projects + graph lists (sidebar Retry button). */
  onRetryLoad?: () => void;
  /** Bump (from App's header crumb) to open the Projects popover; nonce so repeat clicks reopen. */
  openProjectsNonce?: number;
}

const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? "/";
const normPath = (s: string) => (s.length > 1 ? s.replace(/\/+$/, "") : s);
const parentOf = (s: string) => { const m = normPath(s); const i = m.lastIndexOf("/"); return i <= 0 ? "/" : m.slice(0, i); };

interface FsInfo { exists: boolean; isGit: boolean; graphCount: number; added: boolean }

/** Add-project picker as a centered modal dialog (not squeezed into the popover). */
function AddProject({ onAdded, onCancel, initialDir }: {
  onAdded: (p: ProjectSummary) => void; onCancel: () => void; initialDir?: string;
}) {
  const [listing, setListing] = useState<BrowseResult | null>(null);
  const [input, setInput] = useState("");
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [browseError, setBrowseError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [trail, setTrail] = useState<string[]>([]);
  const [info, setInfo] = useState<FsInfo | null>(null);
  const seq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);

  const go = useCallback(async (target: string | undefined, showHidden: boolean) => {
    const id = ++seq.current;
    setLoading(true); setBrowseError("");
    try {
      const r = await api.browse(target, showHidden);
      if (id !== seq.current) return; // a newer navigation superseded this one
      setListing(r); setInput(r.path);
      setTrail((prev) => {
        if (!prev.length) return [r.path];
        const at = prev.indexOf(r.path);
        if (at >= 0) return prev.slice(0, at + 1);
        if (parentOf(prev[prev.length - 1]!) === r.path) return prev.slice(0, -1);
        return [...prev, r.path];
      });
      if (listRef.current) listRef.current.scrollTop = 0;
    } catch (e) {
      if (id !== seq.current) return;
      // Bogus path: clear the stale listing so Add cannot add the wrong folder.
      setBrowseError(errText(e)); setListing(null); setInfo(null);
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void go(initialDir, false);
    return () => { seq.current++; };
  }, [go, initialDir]);

  const listingPath = listing?.path;
  useEffect(() => {
    if (!listingPath) { setInfo(null); return; }
    let dead = false;
    fetch(`/api/fs/info?path=${encodeURIComponent(listingPath)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(r.statusText))))
      .then((d: FsInfo) => { if (!dead) setInfo(d); })
      .catch(() => { if (!dead) setInfo(null); });
    return () => { dead = true; };
  }, [listingPath]);

  const canAdd = !!listing && !loading && normPath(input.trim()) === normPath(listing.path);
  const add = async () => {
    if (busy || !canAdd || !listing) return;
    setBusy(true); setError("");
    try { onAdded(await api.addProject(listing.path)); }
    catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  const summary = info ? [
    info.isGit ? "git repo" : null,
    `${info.graphCount} ${info.graphCount === 1 ? "graph" : "graphs"}`,
    info.added ? "already added" : "not added yet",
  ].filter(Boolean).join(" · ") : "";
  return (
    <div className="set-backdrop picker-backdrop" onClick={(e) => { if (e.target === e.currentTarget) onCancel(); }}>
      <div className="set-dialog picker-dialog" role="dialog" aria-modal="true" aria-label="Add project">
        <form className="newg picker picker-form" onSubmit={(e) => { e.preventDefault(); void add(); }}
          onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}>
          <div className="picker-head">
            <div>
              <h3 className="picker-title">Add project</h3>
              <div className="picker-sub">Pick a git folder — its graphs live in {listing ? `${normPath(listing.path)}/.graph/` : "<folder>/.graph/"}.</div>
            </div>
            <button type="button" className="iconbtn" aria-label="Close add project" title="Close" onClick={onCancel}><Icon.X /></button>
          </div>
          <input className="txt" autoFocus value={input} placeholder="/absolute/path/to/folder" spellCheck={false}
            aria-label="Folder path"
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); if (input.trim()) void go(input.trim(), hidden); } }} />
          <div className="ptools">
            <button type="button" className="sm" disabled={!listing?.parent} title="Parent folder"
              onClick={() => listing?.parent && void go(listing.parent, hidden)}><Icon.Up /> Up</button>
            <button type="button" className="sm" title="Home folder" onClick={() => void go(undefined, hidden)}><Icon.Home /> Home</button>
            <label className="chk">
              <input type="checkbox" checked={hidden}
                onChange={(e) => { setHidden(e.target.checked); void go(listing?.path, e.target.checked); }} />
              Show hidden
            </label>
          </div>
          {!!trail.length && (
            <nav className="picker-trail" aria-label="Visited folders">
              {trail.map((seg, i) => (
                <span key={seg} className="picker-segwrap">
                  {i > 0 && <span aria-hidden="true" className="picker-sep">›</span>}
                  <button type="button" className="picker-seg" title={seg}
                    aria-current={i === trail.length - 1 ? "true" : undefined}
                    onClick={() => void go(seg, hidden)}>{baseName(seg)}</button>
                </span>
              ))}
            </nav>
          )}
          {summary && <div className="picker-summary">{summary}</div>}
          <div className="dirs picker-dirs" ref={listRef} aria-busy={loading}>
            {!listing && loading && <div className="sb-note">Loading…</div>}
            {listing && listing.entries.length === 0 && <div className="sb-note">No sub-folders</div>}
            {listing?.entries.map((d) => (
              <button type="button" key={d.path} className="dir" title={d.path} onClick={() => void go(d.path, hidden)}>
                <Icon.Folder />
                <span className="dname">{d.name}</span>
                {d.isProject && <span className="tag" title="Contains .git or .graph">git</span>}
              </button>
            ))}
          </div>
          <div className="picker-foot">
            {listing && loading && <div className="pstat">Loading…</div>}
            {browseError && <div className="errors">{browseError}</div>}
            <div className="picker-path" title={listing?.path ?? input}>{listing?.path ?? input}</div>
            <div className="row">
              <button type="button" className="sm" onClick={onCancel}>Cancel</button>
              <button type="submit" className="primary sm" disabled={busy || !canAdd} title={listing?.path}>
                {busy ? "Adding…" : "Add project"}
              </button>
            </div>
            {error && <div className="errors">{error}</div>}
          </div>
        </form>
      </div>
    </div>
  );
}

function graphStatusText(g: GraphSummary): string {
  if (g.invalid) return "invalid";
  const failed = g.counts.failed ?? 0;
  if (failed > 0) return `${failed} failed`;
  if (g.needYou > 0) return `${g.needYou} need you`;
  if (g.draft || g.status === "draft") return "draft";
  if (g.status === "attention") return "needs you";
  if (g.status === "done" || g.status === "finished") {
    const finished = finishedCount(g.counts);
    return finished > 0 ? `${finished} done` : "done";
  }
  return g.status;
}

/** Right-side status icon (T3 style): one small coloured icon instead of the old status dot.
 *  Draft rows show no trailing glyph (draft-ness is in the row tooltip instead). */
function StatusIcon({ g }: { g: GraphSummary }) {
  const kind = graphStatusKind(g);
  if (kind === "draft") return null;
  const icons = {
    failed: <Icon.CircleAlert />, attention: <Icon.CircleQuestion />, running: <Icon.CircleDashed />,
    done: <Icon.CircleCheck />, waiting: <Icon.CircleDot />,
  };
  return <span className={"tstat " + kind} role="img" aria-label={graphStatusText(g)}
    title={graphStatusText(g)}>{icons[kind]}</span>;
}

type GraphActions = Pick<SidebarProps, "current" | "onOpen" | "onGraphDeleted" | "onGraphStatusChanged"> & {
  /** Sidebar-local pin/snooze overrides, applied until the next poll brings the server values. */
  onMetaChanged?: (projectId: string, name: string, patch: { pin?: boolean; snoozeUntil?: string | null }) => void;
  /** Delayed-finish toast (Sidebar-owned): the row hands over {projectId,name}; Undo simply never runs it. */
  onFinishRequest?: (req: { projectId: string; name: string; title: string }) => void;
  /** App polite live-region announcer (pin/snooze outcomes); optional toast action renders an Undo-style button. */
  onAnnounce?: (msg: string, action?: { label: string; run: () => void | Promise<void> }) => void;
};

function GraphRow({ g, project, showProject, projectCaption = false, pinMarker = false, numKey, current, onOpen, onGraphDeleted, onGraphStatusChanged, onMetaChanged, onFinishRequest, onAnnounce }: GraphActions & {
  g: GraphSummary; project: ProjectSummary; showProject?: boolean; projectCaption?: boolean; pinMarker?: boolean;
  /** ⌘1–9/⌘0 jump digit ("1".."9","0") for the first ten visible rows; rendered tiny and muted. */
  numKey?: string;
}) {
  type ConfirmMode = "" | "delete" | "finish" | "reset";
  const [confirming, setConfirming] = useState<ConfirmMode>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unsaved, setUnsaved] = useState<UnsavedItem[]>([]);
  const [snoozeOpen, setSnoozeOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const snoozeMenuRef = useRef<HTMLDivElement>(null);
  const rowMenuRef = useRef<HTMLDivElement>(null);
  /** Settled once a rename commits/cancels, so the blur after Enter/Esc cannot commit a second time. */
  const renameDoneRef = useRef(false);
  const overflowRef = useRef<HTMLButtonElement>(null);
  const client = projectApi(project.id);
  const active = current?.projectId === project.id && current.name === g.name;
  const settled = isFinishedGraph(g);
  // No run doc yet: the server 409s Finish, so do not offer it.
  const neverRun = isNeverRunGraph(g);
  const snoozed = isSnoozedActive(g);
  const snoozeStored = !!g.snoozeUntil && Date.parse(g.snoozeUntil) > Date.now();
  const rel = snoozed && g.snoozeUntil ? wakeLabel(g.snoozeUntil) : "";
  const title = graphTitle(g.name, g.title);
  const kind = graphStatusKind(g);
  // Paused/attention graphs can resume (and reset); a running graph with a needs-you item is still running.
  const resumable = !neverRun && !settled && (g.status === "paused" || g.status === "attention" || (kind === "attention" && g.status !== "running"));
  const rowRef = useRef<HTMLDivElement>(null);
  const confirmRef = useRef<HTMLDivElement>(null);
  const wasConfirmingRef = useRef(false);
  const restoreRowRef = useRef(false);
  // Double-click guard: the confirm replaces the row under the cursor, so the
  // second click of a double-click would land on a confirm button. Ignore
  // clicks on the fresh confirm box for 350ms; keyboard activation is unaffected.
  const confirmOpenedAt = useRef(0);
  // Long-press (600ms touch) toggles the pin; the trailing click must not open the graph.
  const lpTimer = useRef<number | null>(null);
  const lpAt = useRef(0);
  const lpClear = () => { if (lpTimer.current !== null) { window.clearTimeout(lpTimer.current); lpTimer.current = null; } };
  // Swapping the row for its confirm box drops focus to <body>; move it into the
  // confirm, and back to the row when the confirm closes.
  useEffect(() => {
    if (confirming) {
      confirmOpenedAt.current = Date.now();
      wasConfirmingRef.current = true;
      (confirmRef.current?.querySelector<HTMLButtonElement>("button[data-keep]:not(:disabled)")
        ?? confirmRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)"))?.focus();
    } else if (wasConfirmingRef.current) {
      wasConfirmingRef.current = false;
      rowRef.current?.focus();
    }
  }, [confirming]);
  useEffect(() => {
    if (restoreRowRef.current && !busy && !confirming) {
      restoreRowRef.current = false;
      const ae = document.activeElement;
      if (ae === document.body || (ae && (rowRef.current?.contains(ae) || confirmRef.current?.contains(ae))))
        rowRef.current?.focus({ preventScroll: true });
    }
  }, [busy, confirming]);
  // Esc cancels the confirm (focus normally sits on Keep inside it, but do not rely on bubbling alone).
  useEffect(() => {
    if (!confirming) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !busy) { e.preventDefault(); setConfirming(""); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [confirming, busy]);
  // Overflow / snooze menus: Esc or a pointer-down outside the row/menus closes them (Projects-popover pattern).
  // Esc returns focus to the ⋯ button when focus was inside the row or a menu.
  useEffect(() => {
    if (!menuOpen && !snoozeOpen) return;
    const releaseEscape = holdEscape();
    const close = () => { setMenuOpen(false); setSnoozeOpen(false); };
    const onDown = (e: globalThis.PointerEvent) => {
      const t = e.target as Node;
      if (!rowRef.current?.contains(t) && !rowMenuRef.current?.contains(t) && !snoozeMenuRef.current?.contains(t)) close();
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        const ae = document.activeElement;
        const hadFocus = !!ae && (rowRef.current?.contains(ae) || rowMenuRef.current?.contains(ae) || snoozeMenuRef.current?.contains(ae));
        close();
        if (hadFocus) overflowRef.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { releaseEscape(); document.removeEventListener("pointerdown", onDown); window.removeEventListener("keydown", onKey); };
  }, [menuOpen, snoozeOpen]);

  /** Run an action; if it fails with an ApiError that carries unsaved items, show them and let the user decide whether to force. */
  const run = async (fn: () => Promise<unknown>, clearOnSuccess: boolean) => {
    setBusy(true); setError(""); setUnsaved([]);
    try {
      await fn();
      if (clearOnSuccess) setConfirming("");
    } catch (e) {
      const items = e instanceof ApiError ? e.unsaved : undefined;
      if (items?.length) {
        setUnsaved(items);
        // Keep the confirm box of the action that was refused so the user can Force it.
        setConfirming(confirming || (settled ? "reset" : "finish"));
      } else {
        setError(errText(e)); setConfirming("");
      }
    } finally { setBusy(false); }
  };
  const del = () => run(async () => {
    const r = await client.deleteGraph(g.name);
    onGraphDeleted(project.id, g.name);
    // Trash undo (App-owned toast, survives this row unmounting): restores the trashed design as a
    // draft — restoreGraph does not bring back the run history the delete already removed.
    const trashId = r?.trashId;
    if (trashId) onAnnounce?.(`Deleted "${title}"`, { label: "Undo", run: async () => {
      try {
        await client.restoreGraph(g.name, trashId);
        onGraphStatusChanged(project.id, g.name, "draft");
        onAnnounce?.("Graph restored");
      } catch (e) { onAnnounce?.(`Couldn't restore "${title}": ${errText(e)}`); }
    } });
  }, true);
  const finish = (force?: boolean) => run(async () => {
    await client.finishGraph(g.name, { force });
    onGraphStatusChanged(project.id, g.name, "finished");
  }, true);
  const reset = (force?: boolean) => run(async () => {
    const r = await client.resetRun(g.name, { force });
    onGraphStatusChanged(project.id, g.name, r.previousStatus === "finished" ? "paused" : r.previousStatus);
  }, true);
  const reopen = () => run(async () => {
    const { status } = await client.reopenGraph(g.name);
    restoreRowRef.current = true;
    onGraphStatusChanged(project.id, g.name, status);
  }, false);
  const pauseRun = () => run(async () => {
    await client.pause(g.name);
    onGraphStatusChanged(project.id, g.name, "paused");
  }, false);
  const resumeRun = () => run(async () => {
    await client.run(g.name);
    onGraphStatusChanged(project.id, g.name, "running");
  }, false);
  const updateMeta = async (patch: { pin?: boolean; snoozeUntil?: string | null }) => {
    // Focus sits on the ⋯ button (or a menu item): closing/disabling it drops
    // focus to <body>, and a pin/snooze may also move the row to another shelf
    // (remount), so record focus here and restore to the row's ⋯ button.
    const ae = document.activeElement;
    const hadFocus = !!ae && (rowRef.current?.contains(ae) || rowMenuRef.current?.contains(ae) || snoozeMenuRef.current?.contains(ae));
    const snoozeWhen = (iso: string) => {
      const d = new Date(iso), t = new Date(), tomorrow = new Date(t);
      tomorrow.setDate(t.getDate() + 1);
      return d.toDateString() === tomorrow.toDateString() && d.getHours() === 9 ? "tomorrow 9 AM"
        : d.toDateString() === t.toDateString() ? "later today" : wakeLabel(iso);
    };
    const msg = patch.pin !== undefined ? (patch.pin ? `Pinned ${title}` : `Unpinned ${title}`)
      : patch.snoozeUntil ? `Snoozed ${title} until ${snoozeWhen(patch.snoozeUntil)}`
        : `Unsnoozed ${title}`;
    const overflowLabel = `More actions for ${title}`;
    setBusy(true); setError("");
    try {
      const r = await client.setGraphMeta(g.name, patch);
      onMetaChanged?.(project.id, g.name, { pin: r.pin, snoozeUntil: r.snoozeUntil });
      onAnnounce?.(msg);
    } catch (e) { setError(errText(e)); }
    finally {
      setBusy(false);
      if (hadFocus) setTimeout(() => {
        document.querySelector<HTMLButtonElement>(`button[aria-label=${JSON.stringify(overflowLabel)}]`)
          ?.focus({ preventScroll: true });
      }, 0);
    }
  };
  const pickSnooze = (iso: string) => { setSnoozeOpen(false); setMenuOpen(false); void updateMeta({ snoozeUntil: iso }); };
  const startRename = () => { setDraftTitle(title); renameDoneRef.current = false; setRenaming(true); };
  const finishRenameInput = (commit: boolean, restoreFocus = false) => {
    if (renameDoneRef.current) return;
    renameDoneRef.current = true;
    const next = draftTitle.trim();
    setRenaming(false);
    // Only keyboard commit/cancel (or a blur that left focus on <body>) may
    // pull focus back to the row; a click/Tab already moved it elsewhere.
    requestAnimationFrame(() => {
      if (restoreFocus || !document.activeElement || document.activeElement === document.body)
        rowRef.current?.focus({ preventScroll: true });
    });
    if (!commit || !next || next === title) return;
    setBusy(true); setError("");
    void client.renameGraph(g.name, next)
      // Existing refresh path: App refetches this project's graph list, so the row title updates.
      .then((r) => { onGraphStatusChanged(project.id, g.name, g.status); onAnnounce?.(`Renamed ${title} to ${r.title}`); })
      .catch((e) => setError(errText(e)))
      .finally(() => setBusy(false));
  };
  const duplicate = async () => {
    setBusy(true); setError("");
    try {
      const r = await client.duplicateGraph(g.name);
      // Same refresh path as rename: refetching the list makes the new row appear.
      onGraphStatusChanged(project.id, r.name, "draft");
      onAnnounce?.(`Duplicated ${title} as ${r.title}`);
    } catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  const closeMenus = () => { setMenuOpen(false); setSnoozeOpen(false); };
  const tip = [g.name, project.path, g.goal, g.lastActivity ?? "",
    snoozed && g.snoozeUntil ? g.snoozeUntil : "",
    kind === "draft" ? "Draft — not run yet" : "",
    g.needYou > 0 ? `${g.needYou} need you` : "",
    g.invalid ? (g.error ?? "invalid graph") : ""].filter(Boolean).join("\n");

  const renderConfirmBox = (mode: ConfirmMode) => {
    const isFinish = mode === "finish";
    const isReset = mode === "reset";
    const question = isFinish
      ? <>Finish “{title}”? Its containers will be stopped.</>
      : isReset
        ? <>Reset run for “{title}”? All lane clones and gv branches will be deleted (graph.json kept).</>
        : <>Delete “{title}”?<br />Its run history will be removed.</>;
    const label = isFinish ? "Finish" : isReset ? "Reset" : "Delete graph";
    const btnClass = isFinish || isReset ? "primary" : "danger";
    // Delete has no unsaved-work guard on the server, so only finish and reset can be forced.
    const action = isFinish ? finish : isReset ? reset : null;
    const forceVerb = isFinish ? "finish the graph" : "reset the run";
    return (
      <div className="trow confirm" onClick={(e) => e.stopPropagation()}>
        <div className="confirmbox" ref={confirmRef}
          onClickCapture={(e) => {
            if (Date.now() - confirmOpenedAt.current < 350) { e.preventDefault(); e.stopPropagation(); }
          }}
          onKeyDown={(e) => trapConfirmTab(e, confirmRef.current)}>
          <span title={g.name}>{question}</span>
          {unsaved.length > 0 && (
            <details open className="unsaved" style={{ margin: "4px 0", fontSize: 12 }}>
              <summary>{unsaved.length} item(s) with unmerged work</summary>
              <ul style={{ margin: 0, paddingLeft: 16 }}>
                {unsaved.map((u, i) => <li key={i}>{u.kind}: {u.name} — {u.detail}</li>)}
              </ul>
            </details>
          )}
          <button className={"sm " + btnClass} disabled={busy}
            onClick={() => void (action ? action() : del())}
            title={action && unsaved.length > 0 ? "Check again; stops if unmerged work remains" : undefined}>
            {busy ? "…" : label}
          </button>
          {action && unsaved.length > 0 && (
            <button className="sm primary" disabled={busy}
              onClick={() => void action(true)}
              title={`Skip the unsaved-work check and ${forceVerb} anyway (unmerged work is lost)`}>Force</button>
          )}
          <button className="sm" data-keep="" disabled={busy} onClick={() => setConfirming("")}>{mode === "delete" ? "Keep graph" : "Keep"}</button>
        </div>
      </div>
    );
  };

  if (confirming && !g.legacy) return renderConfirmBox(confirming);
  return (
    <>
      <div ref={rowRef} role="button" tabIndex={0} aria-label={title} className={"trow" + (active ? " active" : "") + (settled ? " settled" : "")}
        onClick={() => { if (Date.now() - lpAt.current < 900) return; onOpen(project.id, g.name); }} title={tip}
        onTouchStart={(e) => {
          if (g.legacy || settled || busy || renaming || (e.target as HTMLElement).closest("button")) return;
          lpClear();
          lpTimer.current = window.setTimeout(() => { lpTimer.current = null; lpAt.current = Date.now(); void updateMeta({ pin: !g.pin }); }, 600);
        }}
        onTouchMove={lpClear} onTouchEnd={lpClear} onTouchCancel={lpClear}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return; // nested action buttons handle their own keys
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(project.id, g.name); }
          else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const rows = [...(rowRef.current?.closest(".sb-scroll")?.querySelectorAll<HTMLElement>('.trow[tabindex="0"]') ?? [])];
            const i = rows.indexOf(rowRef.current as HTMLElement);
            rows[i + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
          }
        }}>
        <span className="tname">
          {numKey && <span className="gnum" aria-hidden="true" style={{ fontSize: 10, color: "var(--muted)", marginRight: 5 }}>{numKey}</span>}
          {showProject && !projectCaption && <span className="tproj">{project.name} · </span>}
          {pinMarker && g.pin && <span className="tpin" title="Pinned" aria-label="Pinned"><Icon.Pin /></span>}
          {renaming
            ? <input className="txt" autoFocus value={draftTitle} aria-label={`Rename graph ${title}`} spellCheck={false}
                onClick={(e) => e.stopPropagation()}
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setDraftTitle(e.target.value)}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Enter") { e.preventDefault(); finishRenameInput(true, true); }
                  else if (e.key === "Escape") { e.preventDefault(); finishRenameInput(false, true); }
                }}
                onBlur={() => finishRenameInput(true)} />
            : <span className="ttitle">{title}</span>}
          {projectCaption && !renaming && <span className="tproj tproj-cap">{project.name}</span>}
        </span>
        {!g.legacy && g.needYou > 0 && kind !== "attention" && <span className="bang hide-on-hover" title={`${g.needYou} need you`} aria-label={`${g.needYou} need you`}>!</span>}
        {rel && <span className="trel" title={g.snoozeUntil ?? undefined}>{rel}</span>}
        {!g.legacy && <StatusIcon g={g} />}
        {!g.legacy && <span className={"acts graph-acts" + ((menuOpen || snoozeOpen) ? " open" : "")} onClick={(e) => e.stopPropagation()}>
          <button type="button" ref={overflowRef} className="iconbtn row-menu-btn" title="More actions"
            aria-label={`More actions for ${title}`} aria-haspopup="menu" aria-expanded={menuOpen || snoozeOpen} disabled={busy}
            onClick={() => { setSnoozeOpen(false); setMenuOpen((v) => !v); }}><span aria-hidden="true">⋯</span></button>
        </span>}
      </div>
      {menuOpen && !snoozeOpen && (
        <div className="project-menu row-menu" role="menu" aria-label={`Actions for ${title}`} ref={rowMenuRef}
          style={{ position: "static", margin: "2px 8px 6px" }} onClick={(e) => e.stopPropagation()}>
          {settled ? (
            <>
              <button type="button" role="menuitem" className="pm-main" aria-label={`Reopen graph ${title}`} disabled={busy}
                onClick={() => { closeMenus(); void reopen(); }}>Reopen graph</button>
              <button type="button" role="menuitem" className="pm-main" title="Reset run (delete lanes/branches, keep graph.json)" aria-label={`Reset run for graph ${title}`} disabled={busy}
                onClick={() => { closeMenus(); setError(""); setConfirming("reset"); }}>Reset run</button>
            </>
          ) : (
            <>
              {g.status === "running" && (
                <button type="button" role="menuitem" className="pm-main" aria-label={`Pause graph ${title}`} disabled={busy}
                  onClick={() => { closeMenus(); void pauseRun(); }}>Pause run</button>
              )}
              {resumable && (
                <>
                  <button type="button" role="menuitem" className="pm-main" aria-label={`Resume graph ${title}`} disabled={busy}
                    onClick={() => { closeMenus(); void resumeRun(); }}>Resume run</button>
                  <button type="button" role="menuitem" className="pm-main" title="Reset run (delete lanes/branches, keep graph.json)" aria-label={`Reset run for graph ${title}`} disabled={busy}
                    onClick={() => { closeMenus(); setError(""); setConfirming("reset"); }}>Reset run…</button>
                </>
              )}
              {neverRun && (
                <button type="button" role="menuitem" className="pm-main" aria-label={`Run graph ${title}`} disabled={busy}
                  onClick={() => { closeMenus(); void resumeRun(); }}>Run graph</button>
              )}
              {!neverRun && (
                <button type="button" role="menuitem" className="pm-main" title="Finish graph (stop its containers)" aria-label={`Finish graph ${title}`} disabled={busy}
                  onClick={() => {
                    closeMenus();
                    setError(""); setUnsaved([]);
                    // Delayed execute: the toast's Undo cancels before any server call.
                    // If the server then refuses (unsaved work), run() falls back to the confirm box.
                    if (onFinishRequest) onFinishRequest({ projectId: project.id, name: g.name, title });
                    else setConfirming("finish");
                  }}>Finish graph</button>
              )}
              <button type="button" role="menuitem" className="pm-main" aria-label={g.pin ? `Unpin graph ${title}` : `Pin graph ${title}`} disabled={busy}
                onClick={() => { void updateMeta({ pin: !g.pin }); closeMenus(); }}>{g.pin ? "Unpin graph" : "Pin graph"}</button>
              {snoozeStored ? (
                <button type="button" role="menuitem" className="pm-main" aria-label={`Wake graph ${title}`} disabled={busy}
                  onClick={() => { void updateMeta({ snoozeUntil: null }); closeMenus(); }}>Wake now</button>
              ) : (
                <button type="button" role="menuitem" className="pm-main" aria-label={`Snooze graph ${title}`} aria-haspopup="menu" aria-expanded={snoozeOpen} disabled={busy}
                  onClick={() => { setMenuOpen(false); setSnoozeOpen(true); }}>Snooze graph…</button>
              )}
            </>
          )}
          <button type="button" role="menuitem" className="pm-main" aria-label={`Rename graph ${title}`} disabled={busy}
            onClick={() => { closeMenus(); setError(""); startRename(); }}>Rename graph…</button>
          <button type="button" role="menuitem" className="pm-main" title="Copy graph.json only (no run state)" aria-label={`Duplicate graph ${title}`} disabled={busy}
            onClick={() => { closeMenus(); void duplicate(); }}>Duplicate graph</button>
          <button type="button" role="menuitem" className="pm-main danger" aria-label={`Delete graph ${title}`} disabled={busy}
            onClick={() => { closeMenus(); setError(""); setConfirming("delete"); }}>Delete graph</button>
        </div>
      )}
      {snoozeOpen && !snoozeStored && (
        <div className="project-menu" role="menu" aria-label={`Snooze ${title}`} ref={snoozeMenuRef}
          style={{ position: "static", margin: "2px 8px 6px" }} onClick={(e) => e.stopPropagation()}>
          <button type="button" role="menuitem" className="pm-main" disabled={busy}
            onClick={() => pickSnooze(snoozeLaterToday())}>Later today</button>
          <button type="button" role="menuitem" className="pm-main" disabled={busy} style={{ fontWeight: 600 }}
            onClick={() => pickSnooze(snoozeUntilTomorrow9())}>Tomorrow 9:00 <span style={{ color: "var(--muted)", fontWeight: 400 }}>· default</span></button>
          <button type="button" role="menuitem" className="pm-main" disabled={busy}
            onClick={() => pickSnooze(snoozeNextWeek())}>Next week</button>
        </div>
      )}
      {error && <div className="errors">{error}</div>}
    </>
  );
}

/** Inline "Remove project" confirmation, shown inside the projects popover. */
function RemoveProject({ project, onCancel, onRemoved }: {
  project: ProjectSummary; onCancel: () => void; onRemoved: (id: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const remove = async () => {
    setBusy(true); setError("");
    try { await api.removeProject(project.id); onRemoved(project.id); }
    catch (e) { setError(errText(e)); setBusy(false); }
  };
  return (
    <div className="pconfirm" role="alert">
      <div>Remove “{project.name}” from Graphview? Its folder and graphs stay on disk.</div>
      <div className="row">
        <button className="sm" disabled={busy} onClick={onCancel}>Cancel</button>
        <button className="danger sm" disabled={busy} onClick={() => void remove()}>{busy ? "Removing…" : "Remove"}</button>
      </div>
      {error && <div className="errors">{error}</div>}
    </div>
  );
}

/** Popover listing every project: switch to one, remove one, or add a new one (T3 project-scope control). */
function ProjectMenu({ projects, currentProjectId, onSelect, onProjectAdded, onProjectRemoved, heading = "Projects", graphCounts, startDir }: {
  projects: ProjectSummary[];
  currentProjectId: string | null;
  onSelect: (projectId: string) => void;
  onProjectAdded: (p: ProjectSummary) => void;
  onProjectRemoved: (id: string) => void;
  /** "Projects" normally; "New graph in…" when opened from New graph with >1 project. */
  heading?: string;
  /** Per-project graph counts, only for the new-graph intent (from already-loaded lists). */
  graphCounts?: Record<string, number | undefined>;
  /** Picker start folder: the default project's parent. */
  startDir?: string;
}) {
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<ProjectSummary | null>(null);
  const [preview, setPreview] = useState<{ project: ProjectSummary; port: string } | null>(null);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  /** Open the project's preview portal, or its port editor when unset (or shift-clicked). */
  const openPreview = async (project: ProjectSummary, change: boolean) => {
    setPreviewError(null);
    const client = projectApi(project.id);
    try {
      const { devServer } = await client.devServer();
      if (devServer && !change) {
        window.open(client.previewPortalUrl(), "_blank", "noopener");
        return;
      }
      setPreview({ project, port: devServer ? String(devServer.port) : "" });
    } catch (e) { setPreviewError(humanError(e)); }
  };

  const savePreview = async () => {
    if (!preview) return;
    const port = Number(preview.port.trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) { setPreviewError("Enter a port between 1 and 65535"); return; }
    setPreviewError(null);
    setPreviewBusy(true);
    try {
      const client = projectApi(preview.project.id);
      await client.setDevServer(port);
      const url = client.previewPortalUrl();
      setPreview(null);
      window.open(url, "_blank", "noopener");
    } catch (e) { setPreviewError(humanError(e)); }
    finally { setPreviewBusy(false); }
  };

  return (
    <>
      <div className="project-menu" role="menu" aria-label={heading}>
        <div className="pm-head">{heading}</div>
        {projects.map((project) => {
          const count = graphCounts?.[project.id];
          return (
            <div key={project.id}>
              <div className={"pm-item" + (project.id === currentProjectId ? " active" : "") + (project.missing ? " missing" : "")}>
                <button type="button" role="menuitem" className="pm-main" disabled={project.missing}
                  title={project.path + (project.missing ? " (folder is missing)" : "")}
                  onClick={() => onSelect(project.id)}>
                  <Icon.Folder />
                  <span className="pm-text">
                    <span className="pname">{project.name}</span>
                    <span className="ppath">{project.path}{count !== undefined ? ` · ${count} ${count === 1 ? "graph" : "graphs"}` : ""}</span>
                    {project.isDefault && <span className="pcap">Started with Graphview</span>}
                    {project.missing && <span className="pmissing">(missing folder)</span>}
                  </span>
                </button>
                <button type="button" className="iconbtn" disabled={project.missing}
                  title="Preview this project’s dev server (shift-click to change the port)"
                  aria-label={`Preview ${project.name}`} onClick={(e) => void openPreview(project, e.shiftKey)}><Icon.External /></button>
                {!project.isDefault && (
                  <button type="button" className="iconbtn danger" title="Remove project" aria-label={`Remove project ${project.name}`}
                    onClick={() => setRemoving(project)}><Icon.Trash /></button>
                )}
              </div>
              {preview?.project.id === project.id && (
                <div className="pm-preview" role="group" aria-label={`Preview port for ${project.name}`}>
                  <input className="pm-preview-port" aria-label="Dev server port" inputMode="numeric" placeholder="127.0.0.1 port"
                    value={preview.port} autoFocus
                    onChange={(e) => setPreview({ ...preview, port: e.target.value })}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") { e.preventDefault(); void savePreview(); }
                      if (e.key === "Escape") setPreview(null);
                    }} />
                  <button type="button" className="sm primary" disabled={previewBusy} onClick={() => void savePreview()}>{previewBusy ? "Saving…" : "Open"}</button>
                  <button type="button" className="sm" onClick={() => setPreview(null)}>Cancel</button>
                </div>
              )}
              {removing?.id === project.id && (
                <RemoveProject project={project} onCancel={() => setRemoving(null)} onRemoved={onProjectRemoved} />
              )}
            </div>
          );
        })}
        {!projects.length && <div className="sb-note">No projects</div>}
        {previewError && <div className="sb-note" role="alert">{previewError}</div>}
        <div className="pm-sep" role="separator" />
        <button type="button" role="menuitem" className="pm-add" aria-expanded={adding} onClick={() => setAdding((a) => !a)}>
          <Icon.FolderPlus /> Add project
        </button>
      </div>
      {adding && (
        <AddProject initialDir={startDir} onCancel={() => setAdding(false)}
          onAdded={(proj) => { setAdding(false); onProjectAdded(proj); }} />
      )}
    </>
  );
}

function ActivityItem({ r }: { r: ActivityRow }) {
  return (
    <div role="button" tabIndex={0} className={`act ${r.group}` + (r.selected ? " sel" : "")} onClick={r.onClick}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); r.onClick(); } }}>
      <span className="aicon">
        {r.group === "attention" ? <span className="bang">!</span>
          : r.group === "proposal" ? <Icon.Sparkle /> : <span className="adot" />}
      </span>
      <div className="abody">
        <div className="atitle">{r.title}</div>
        {r.text && <div className="atext">{r.text}</div>}
        {r.badge ? <span className="abadge">{r.badge}</span> : null}
      </div>
    </div>
  );
}

/** Failed / needs-you / proposal / running rows of the open graph, plus a collapsed "N done" row. */
function ActivitySection({ activity }: { activity: NonNullable<SidebarProps["activity"]> }) {
  const [showDone, setShowDone] = useState(false);
  const { rows, done } = activity;
  if (!rows.length && !done.length) return null;
  return (
    <section className="activity" aria-label="Activity">
      <div className="sb-head" title={activity.title}><span>Activity</span></div>
      {rows.map((r) => <ActivityItem key={r.key} r={r} />)}
      {done.length > 0 && (
        <>
          <button type="button" className="donetoggle" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
            <span className={"chev" + (showDone ? " open" : "")}><Icon.Chevron /></span>
            {done.length} done
          </button>
          {showDone && done.map((r) => <ActivityItem key={r.key} r={r} />)}
        </>
      )}
    </section>
  );
}

function NotifyButton({ notify, history, iconOnly }: { notify: SidebarProps["notify"]; history: SidebarProps["notifications"]; iconOnly?: boolean }) {
  const { state } = notify;
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open]);
  const label = state === "on" ? "Notifications on"
    : state === "blocked" ? "Notifications blocked" : "Notifications";
  return (
    <span ref={wrap} className={iconOnly ? "rail-popwrap" : "notify-wrap"}>
      <button type="button" className={`iconbtn bell ${state}` + (iconOnly ? " rail-btn" : "")}
        aria-expanded={open} aria-haspopup="dialog" aria-label={`${label}${history.unread ? `, ${history.unread} unread` : ""}`}
        title={notify.hint ? `${label}: ${notify.hint}` : label}
        onClick={() => { if (!open) history.onRead(); setOpen((v) => !v); }}>
        {state === "on" ? <Icon.Bell /> : <Icon.BellOff />}
        {state === "blocked" && <span className="bell-dot" aria-hidden="true" />}
        {history.unread > 0 && <span className="bell-count" aria-hidden="true">{history.unread > 9 ? "9+" : history.unread}</span>}
      </button>
      {open && (
        <div className={iconOnly ? "rail-pop notify-pop rail" : "notify-pop"} role="dialog" aria-label="Notifications">
          <div className="nm-head">
            <span>Notifications</span>
            <button type="button" className="iconbtn" aria-label="Clear notifications" title="Clear notifications"
              disabled={!history.entries.length} onClick={history.onClear}><Icon.Trash /></button>
          </div>
          {history.entries.length === 0
            ? <div className="nm-empty">Nothing yet. Run updates, failures and items that need you land here.</div>
            : <ul className="nm-list">
              {history.entries.map((e) => (
                <li key={e.id}>
                  <button type="button" className="nm-item" onClick={() => { history.onOpen(e.key); setOpen(false); }}>
                    <span className={"nm-kind " + e.kind} aria-hidden="true" />
                    <span className="nm-text"><span className="nm-title">{e.title}</span><span className="nm-body">{e.body}</span></span>
                    <span className="nm-time">{historyTime(e.time)}</span>
                  </button>
                </li>
              ))}
            </ul>}
          <div className="nm-foot">
            <button type="button" className="nm-toggle" aria-pressed={state === "on"} onClick={notify.onToggle}>
              {state === "on" ? <Icon.Bell /> : <Icon.BellOff />}
              {state === "on" ? "Browser notifications on" : state === "blocked" ? "Browser notifications blocked" : "Turn on browser notifications"}
            </button>
          </div>
        </div>
      )}
    </span>
  );
}

/** Collapsed-state key of the "Settled" shelf (shared by the whole flat list). */
const LS_SETTLED = "graphview:settled-shown";
/** Collapsed-state key of the "Snoozed" shelf (same pattern as Settled). */
const LS_SNOOZED = "graphview:snoozed-shown";

export function Sidebar(p: SidebarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  // True when the Projects popover was opened by the New graph button: picking a
  // project then starts a draft there instead of merely switching scope (T3-style).
  const [menuNew, setMenuNew] = useState(false);
  const { collapsed, query } = p;
  const searching = !!query.trim();
  const searchInput = useRef<HTMLInputElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const railPopRef = useRef<HTMLSpanElement>(null);
  /** Last Projects-open nonce from App (header crumb); a change opens the popover. */
  const openNonceSeen = useRef(p.openProjectsNonce ?? 0);
  useEffect(() => {
    if ((p.openProjectsNonce ?? 0) === openNonceSeen.current) return;
    openNonceSeen.current = p.openProjectsNonce ?? 0;
    setMenuNew(false); setMenuOpen(true);
  }, [p.openProjectsNonce]);
  const clearSearch = () => { p.onQueryChange(""); searchInput.current?.focus(); };
  // Pin/snooze edits apply locally right away; App's poll (every few seconds) then
  // brings the same values from the server, at which point the override is dropped.
  const [metaOverrides, setMetaOverrides] = useState<Record<string, { pin?: boolean; snoozeUntil?: string | null }>>({});
  const onMetaChanged = useCallback((projectId: string, name: string, patch: { pin?: boolean; snoozeUntil?: string | null }) => {
    const key = `${projectId}/${name}`;
    setMetaOverrides((m) => ({ ...m, [key]: { ...m[key], ...patch } }));
  }, []);
  const listsWithMeta = useMemo(() => {
    if (!Object.keys(metaOverrides).length) return p.graphsByProject;
    const out: Record<string, GraphSummary[] | undefined> = { ...p.graphsByProject };
    for (const [pid, list] of Object.entries(out)) {
      if (list) out[pid] = list.map((g) => {
        const o = metaOverrides[`${pid}/${g.name}`];
        return o ? { ...g, ...o } : g;
      });
    }
    return out;
  }, [p.graphsByProject, metaOverrides]);
  useEffect(() => {
    if (!Object.keys(metaOverrides).length) return;
    setMetaOverrides((prev) => {
      const next = { ...prev };
      let changed = false;
      for (const [key, o] of Object.entries(prev)) {
        const slash = key.lastIndexOf("/");
        const g = p.graphsByProject[key.slice(0, slash)]?.find((x) => x.name === key.slice(slash + 1));
        if (!g) continue;
        const pinMatches = o.pin === undefined || !!g.pin === o.pin;
        const snoozeMatches = o.snoozeUntil === undefined || (g.snoozeUntil ?? null) === o.snoozeUntil;
        if (pinMatches && snoozeMatches) { delete next[key]; changed = true; }
      }
      return changed ? next : prev;
    });
  }, [metaOverrides, p.graphsByProject]);

  // Single delayed-finish toast, executed from here (not via a row closure, which may
  // have unmounted): Undo drops it before any server call, the timer runs it 5s later,
  // and a new Finish FLUSHES a still-pending one immediately instead of overwriting it.
  // Unsaved-work refusals land in a Sidebar-owned confirm box (pendingRefusal below).
  type FinishReq = { projectId: string; name: string; title: string };
  const [pendingFinish, setPendingFinish] = useState<FinishReq | null>(null);
  const [pendingRefusal, setPendingRefusal] = useState<{ projectId: string; name: string; title: string; unsaved: UnsavedItem[] } | null>(null);
  const [refusalBusy, setRefusalBusy] = useState(false);
  const [finishError, setFinishError] = useState("");
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<FinishReq | null>(null);
  const statusChangedRef = useRef(p.onGraphStatusChanged);
  statusChangedRef.current = p.onGraphStatusChanged;
  const executeFinish = useCallback(async (req: FinishReq, force?: boolean) => {
    setFinishError("");
    try {
      await projectApi(req.projectId).finishGraph(req.name, { force });
      statusChangedRef.current(req.projectId, req.name, "finished");
      setPendingRefusal((cur) => (cur?.projectId === req.projectId && cur.name === req.name ? null : cur));
    } catch (e) {
      const items = e instanceof ApiError ? e.unsaved : undefined;
      if (items?.length) setPendingRefusal({ projectId: req.projectId, name: req.name, title: req.title, unsaved: items });
      else setFinishError(errText(e));
    }
  }, []);
  const clearPendingFinish = useCallback(() => {
    if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = null;
    pendingRef.current = null;
    setPendingFinish(null);
  }, []);
  const requestFinish = useCallback((req: FinishReq) => {
    const prev = pendingRef.current;
    if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current);
    pendingTimerRef.current = null;
    pendingRef.current = null;
    setPendingFinish(null);
    if (prev) void executeFinish(prev); // flush: never silently drop a requested finish
    pendingRef.current = req;
    setPendingFinish(req);
    pendingTimerRef.current = setTimeout(() => {
      const cur = pendingRef.current;
      pendingTimerRef.current = null;
      pendingRef.current = null;
      setPendingFinish(null);
      if (cur) void executeFinish(cur);
    }, 5000);
  }, [executeFinish]);
  useEffect(() => () => { if (pendingTimerRef.current) clearTimeout(pendingTimerRef.current); }, []);
  // Header Finish (App) reuses this same delayed requester/toast instead of finishing immediately.
  useEffect(() => {
    if (!p.finishRequestRef) return;
    p.finishRequestRef.current = requestFinish;
    return () => { p.finishRequestRef!.current = null; };
  }, [p.finishRequestRef, requestFinish]);
  // The finish-error banner is transient: auto-dismiss after 6s (or via its × button below).
  useEffect(() => {
    if (!finishError) return;
    const t = setTimeout(() => setFinishError(""), 6000);
    return () => clearTimeout(t);
  }, [finishError]);

  const results = useMemo(() => searchGraphs(p.projects, listsWithMeta, query), [p.projects, listsWithMeta, query]);
  // Search rows carry a project prefix only when the results actually span projects.
  const multiProjectResults = new Set(results.map((r) => r.project.id)).size > 1;
  const searchLoading = searching && p.projects.some((proj) => !proj.missing && !p.graphsByProject[proj.id]);
  const listLoading = p.projects.some((proj) => !proj.missing && p.graphsByProject[proj.id] === undefined);
  // ~6s with no list data: stop showing a perpetual "Loading…" and offer a Retry instead.
  const effectiveLoading = p.loadingLists ?? listLoading;
  const [stalled, setStalled] = useState(false);
  const [stallNonce, setStallNonce] = useState(0);
  useEffect(() => {
    if (!effectiveLoading) { setStalled(false); return; }
    const t = setTimeout(() => setStalled(true), 6000);
    return () => clearTimeout(t);
  }, [effectiveLoading, stallNonce]);
  const retryLoad = () => { setStalled(false); setStallNonce((n) => n + 1); p.onRetryLoad?.(); };
  const loadProblem = p.loadError ? `Couldn't load graphs: ${p.loadError}`
    : stalled && effectiveLoading ? "Still loading — server may be down." : "";
  const graphActions: GraphActions = {
    current: p.current, onOpen: p.onOpen, onGraphDeleted: p.onGraphDeleted, onGraphStatusChanged: p.onGraphStatusChanged,
    onMetaChanged, onFinishRequest: requestFinish, onAnnounce: p.onAnnounce,
  };
  const flat = useMemo(() => splitFlatGraphs(p.projects, listsWithMeta), [p.projects, listsWithMeta]);
  const [showSettled, setShowSettled] = useState(() => {
    try { return localStorage.getItem(LS_SETTLED) === "1"; } catch { return false; }
  });
  const toggleSettled = () => {
    setShowSettled((shown) => {
      const next = !shown;
      try { localStorage.setItem(LS_SETTLED, next ? "1" : "0"); } catch { /* storage unavailable */ }
      return next;
    });
  };
  const [showSnoozed, setShowSnoozed] = useState(() => {
    try { return localStorage.getItem(LS_SNOOZED) === "1"; } catch { return false; }
  });
  const toggleSnoozed = () => {
    setShowSnoozed((shown) => {
      const next = !shown;
      try { localStorage.setItem(LS_SNOOZED, next ? "1" : "0"); } catch { /* storage unavailable */ }
      return next;
    });
  };
  const dupTitles = useMemo(() => {
    const seen = new Map<string, Set<string>>();
    for (const proj of p.projects.filter((x) => !x.missing)) for (const g of p.graphsByProject[proj.id] ?? []) {
      const t = graphTitle(g.name, g.title);
      seen.set(t, (seen.get(t) ?? new Set<string>()).add(proj.id));
    }
    return new Set([...seen].filter(([, s]) => s.size > 1).map(([t]) => t));
  }, [p.projects, p.graphsByProject]);
  // ⌘1–9/⌘0 jump digits for the first ten visible rows (visible order below, as in App).
  const numKeyOf = (i: number) => (i < 9 ? String(i + 1) : i === 9 ? "0" : undefined);
  const graphRow = ({ project, graph: g }: FlatGraphEntry, numKey?: string) => (
    <GraphRow key={`${project.id}/${g.name}`} g={g} project={project} pinMarker numKey={numKey} projectCaption={p.projects.length > 1} showProject={dupTitles.has(graphTitle(g.name, g.title))} {...graphActions} />
  );

  const usable = p.projects.filter((x) => !x.missing);
  // T3's new-thread button goes straight to a draft when the scope is unambiguous.
  const onNewGraphClick = () => {
    if (usable.length === 1) p.onNewGraph(usable[0].id);
    else { setMenuNew(true); setMenuOpen(true); }
  };
  const newGraphTitle = (usable.length === 1 ? `New graph in ${usable[0].name}`
    : usable.length === 0 ? "New graph (add a project first)" : "New graph (pick a project)") + " (⌘N)";

  // Projects popover (shared by the expanded header button and the collapsed rail):
  // intent heading + graph counts only when opened from New graph with >1 project.
  const projectMenu = (
    <ProjectMenu projects={p.projects} currentProjectId={p.current?.projectId ?? null}
      heading={menuNew && usable.length > 1 ? "New graph in…" : "Projects"}
      graphCounts={menuNew ? Object.fromEntries(p.projects.map((pr) => [pr.id, p.graphsByProject[pr.id]?.length])) : undefined}
      startDir={(() => { const d = p.projects.find((x) => x.isDefault); return d ? parentOf(d.path) : undefined; })()}
      onSelect={(id) => { setMenuOpen(false); if (menuNew) p.onNewGraph(id); else p.onOpen(id, null); setMenuNew(false); }}
      onProjectAdded={p.onProjectAdded}
      onProjectRemoved={p.onProjectRemoved} />
  );

  // Close the projects popover when clicking anywhere outside it (header row or rail popover).
  useEffect(() => {
    if (!menuOpen) return;
    const releaseEscape = holdEscape();
    const onDown = (e: globalThis.PointerEvent) => {
      const t = e.target as Node;
      if (!topRef.current?.contains(t) && !railPopRef.current?.contains(t)) setMenuOpen(false);
    };
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector(".picker-dialog")) setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => { releaseEscape(); document.removeEventListener("pointerdown", onDown); window.removeEventListener("keydown", onKey); };
  }, [menuOpen]);

  // Phone drawer: swipe left on the open drawer closes it.
  const drawerSwipeX = useRef<number | null>(null);
  const drawerRef = useRef<HTMLElement>(null);
  const drawerCloseRef = useRef<HTMLButtonElement>(null);
  // App passes onClose as a fresh inline arrow each render; a ref keeps the drawer
  // effect from re-running (and stealing focus) on every re-render while open.
  const onCloseRef = useRef(p.onClose);
  onCloseRef.current = p.onClose;
  // Phone drawer: while open, focus its close button, make the page behind the
  // scrim inert, and keep Tab inside; on close, restore focus to the opener
  // (the menu button). Esc closes it (unless a modal above it — its Esc wins).
  useEffect(() => {
    if (!p.drawer || !p.drawerOpen) return;
    const drawer = drawerRef.current;
    if (!drawer) return;
    const opener = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement : null;
    const backgrounds = [...document.querySelectorAll<HTMLElement>(".maincol")].filter((el) => !drawer.contains(el));
    backgrounds.forEach((el) => { el.inert = true; });
    drawerCloseRef.current?.focus({ preventScroll: true });
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        if (document.querySelector(".set-dialog")) return;
        e.preventDefault();
        onCloseRef.current?.();
        return;
      }
      if (e.key !== "Tab" || !drawer.contains(document.activeElement)) return;
      const els = [...drawer.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])')]
        .filter((el) => typeof el.checkVisibility !== "function" || el.checkVisibility());
      if (!els.length) return;
      e.preventDefault();
      const cur = els.indexOf(document.activeElement as HTMLElement);
      const next = e.shiftKey
        ? (cur <= 0 ? els.length - 1 : cur - 1)
        : (cur < 0 || cur === els.length - 1 ? 0 : cur + 1);
      els[next]?.focus({ preventScroll: true });
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      backgrounds.forEach((el) => { el.inert = false; });
      if (opener?.isConnected && drawer.contains(document.activeElement)) {
        opener.focus({ preventScroll: true });
      }
    };
  }, [p.drawer, p.drawerOpen]);

  const draftProject = p.current?.projectId ?? usable[0]?.id ?? null;
  const alertTip = p.railAlert === "failed" ? "Something failed in one of your graphs"
    : p.railAlert === "attention" ? "Something needs you" : "";
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <nav id="inbox" ref={drawerRef} className={"sidebar" + (collapsed ? " collapsed" : "") + (p.drawer ? " drawer" : "") + (p.drawer && p.drawerOpen ? " open" : "")} aria-label="Projects and activity"
      onTouchStart={(e) => { drawerSwipeX.current = e.touches[0]?.clientX ?? null; }}
      onTouchEnd={(e) => {
        const x = e.changedTouches[0]?.clientX;
        if (p.drawer && p.drawerOpen && drawerSwipeX.current !== null && x !== undefined && x - drawerSwipeX.current < -60) p.onClose?.();
        drawerSwipeX.current = null;
      }}>
      <div className="sb-brand">
        {!collapsed && <span className="brand-name"><Icon.Logo /> Graphview</span>}
        {p.drawer && <button type="button" ref={drawerCloseRef} className="iconbtn drawer-close" aria-label="Close sidebar" onClick={p.onClose}><Icon.X /></button>}
        <button type="button" className="iconbtn sb-toggle" aria-expanded={!collapsed} aria-label={toggleLabel}
          title={`${toggleLabel}${alertTip ? ` · ${alertTip}` : ""} (Ctrl/Cmd+B)`} onClick={p.onToggleCollapsed}>
          {collapsed ? <span className="t-expand" aria-hidden="true">›</span> : <Icon.PanelLeft />}
          {collapsed && p.railAlert && <span className={"raildot " + p.railAlert} aria-hidden="true" />}
        </button>
      </div>
      {collapsed && (
        <div className="sb-rail">
          <button type="button" className="iconbtn rail-btn" title="New graph (⌘N)" aria-label="New graph"
            disabled={!draftProject} onClick={() => draftProject && p.onNewGraph(draftProject)}><Icon.SquarePen /></button>
          <span className="rail-popwrap" ref={railPopRef}>
            <button type="button" className="iconbtn rail-btn" title="Projects" aria-label="Projects"
              aria-expanded={menuOpen} aria-haspopup="menu"
              onClick={() => { setMenuNew(false); setMenuOpen((v) => !v); }}><Icon.Folder /></button>
            {menuOpen && <div className="rail-pop">{projectMenu}</div>}
          </span>
          <button type="button" className="iconbtn rail-btn" title="Library — templates and parts" aria-label="Library"
            onClick={() => p.onOpenLibrary?.()}><Icon.Library /></button>
          <div className="rail-spacer" />
          <NotifyButton notify={p.notify} history={p.notifications} iconOnly />
          <button type="button" className="iconbtn rail-btn" title="Settings" aria-label="Settings" onClick={(e) => p.onOpenSettings(e.currentTarget)}><Icon.Gear /></button>
          <button type="button" className="iconbtn rail-btn" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts" onClick={() => p.onOpenShortcuts?.()}><span aria-hidden="true" style={{ fontWeight: 700 }}>?</span></button>
        </div>
      )}
      <div className="sb-body" hidden={collapsed} onKeyDown={(e) => {
        if (e.key === "Escape" && query) { e.preventDefault(); clearSearch(); }
        else if (e.key === "Escape" && menuOpen) { e.preventDefault(); setMenuOpen(false); }
      }}>
        <div className="sb-top" ref={topRef}>
          <div className="sb-search">
            <span className="sic" aria-hidden="true"><Icon.Search /></span>
            <input ref={searchInput} type="search" aria-label="Search graphs across all projects" placeholder="Filter graphs…"
              value={query} onChange={(e) => p.onQueryChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== "Enter") return;
                const first = firstSearchResult(results);
                if (!first) return;
                e.preventDefault();
                p.onOpen(first.project.id, first.graph.name);
              }} />
            {query && <button type="button" className="iconbtn" aria-label="Clear graph search" onClick={clearSearch}><Icon.X /></button>}
          </div>
          <button type="button" className="iconbtn sb-scope" aria-label="Projects" title="Projects"
            aria-expanded={menuOpen} aria-haspopup="menu" onClick={() => { setMenuNew(false); setMenuOpen((v) => !v); }}>
            <Icon.Folder />
            <span className="chev"><Icon.ChevronDown /></span>
          </button>
          {menuOpen && !collapsed && projectMenu}
        </div>
        <div className="sb-librow">
          <button type="button" className="shelf" title="Library — templates and parts" aria-label="Library"
            onClick={() => p.onOpenLibrary?.()}>
            <Icon.Library />
            <span className="slabel">Library</span>
          </button>
          <button type="button" className="sm sb-newgraph" aria-label="New graph" title={newGraphTitle}
            disabled={!usable.length} onClick={onNewGraphClick}>+ New graph</button>
        </div>
        <div className="sb-scroll">
          <div className="sb-scroll-in">
          {loadProblem && (
            <div className="sb-note" role="alert">{loadProblem}{" "}
              <button type="button" className="sm" onClick={retryLoad}>Retry</button>
            </div>
          )}
          {searching ? (
            <section aria-label="Graph search results" aria-busy={searchLoading}>
              {results.map(({ project, graph: g }, i) => (
                <GraphRow key={`${project.id}/${g.name}`} g={g} project={project} showProject={multiProjectResults} pinMarker numKey={numKeyOf(i)} {...graphActions} />
              ))}
              {searchLoading && !loadProblem ? <div className="sb-note" role="status">Loading graphs…</div>
                : !results.length && !loadProblem && <div className="sb-note" role="status">No matching graphs</div>}
            </section>
          ) : (
            <section aria-label="Graphs">
              {flat.pinned.map((e, i) => graphRow(e, numKeyOf(i)))}
              {!!flat.pinned.length && <div className="pinned-divider" role="separator" />}
              {flat.main.map((e, i) => graphRow(e, numKeyOf(flat.pinned.length + i)))}
              {!p.projects.length && !loadProblem && <div className="sb-note">No projects</div>}
              {!!flat.snoozed.length && (
                <>
                  <button type="button" className="shelf" aria-expanded={showSnoozed} onClick={toggleSnoozed}>
                    <span className="slabel">Snoozed</span>
                    {!showSnoozed && <span className="scount">{flat.snoozed.length}</span>}
                    <span className={"schev" + (showSnoozed ? " open" : "")}><Icon.ChevronDown /></span>
                  </button>
                  {showSnoozed && flat.snoozed.map((e, i) => graphRow(e, numKeyOf(flat.pinned.length + flat.main.length + i)))}
                </>
              )}
              {!!p.projects.length && !flat.pinned.length && !flat.main.length && !flat.snoozed.length && !flat.finished.length && !loadProblem && (
                <div className="sb-note">{listLoading ? "Loading…" : "No graphs yet"}</div>
              )}
            </section>
          )}
          {p.activity && <ActivitySection key={p.activity.graph} activity={p.activity} />}
          {!searching && !!flat.finished.length && (
            <div className="sb-settled">
              <button type="button" className="shelf" aria-expanded={showSettled} onClick={toggleSettled}>
                <span className="slabel">Settled</span>
                {!showSettled && <span className="scount">{flat.finished.length}</span>}
                <span className={"schev" + (showSettled ? " open" : "")}><Icon.ChevronDown /></span>
              </button>
              {showSettled && flat.finished.map((e, i) => graphRow(e, numKeyOf(flat.pinned.length + flat.main.length + (showSnoozed ? flat.snoozed.length : 0) + i)))}
            </div>
          )}
          </div>
        </div>
        {pendingFinish && (
          <div className="finish-toast" role="status">
            <span>Finishing {pendingFinish.title}</span>
            <button type="button" className="sm" onClick={clearPendingFinish}>Undo</button>
          </div>
        )}
        {finishError && (
          <div className="errors" role="alert">{finishError}
            <button type="button" className="iconbtn" aria-label="Dismiss error" title="Dismiss" onClick={() => setFinishError("")}>×</button>
          </div>
        )}
        {pendingRefusal && (
          <div className="trow confirm" onClick={(e) => e.stopPropagation()}>
            <div className="confirmbox" onKeyDown={(e) => {
              if (e.key === "Escape" && !refusalBusy) { e.preventDefault(); setPendingRefusal(null); return; }
              trapConfirmTab(e, e.currentTarget);
            }}>
              <span title={pendingRefusal.name}>Finish “{pendingRefusal.title}”? Its containers will be stopped.</span>
              <details open className="unsaved" style={{ margin: "4px 0", fontSize: 12 }}>
                <summary>{pendingRefusal.unsaved.length} item(s) with unmerged work</summary>
                <ul style={{ margin: 0, paddingLeft: 16 }}>
                  {pendingRefusal.unsaved.map((u, i) => <li key={i}>{u.kind}: {u.name} — {u.detail}</li>)}
                </ul>
              </details>
              <button className="sm primary" disabled={refusalBusy}
                onClick={() => { setRefusalBusy(true); void executeFinish(pendingRefusal).finally(() => setRefusalBusy(false)); }}
                title="Check again; stops if unmerged work remains">Finish</button>
              <button className="sm primary" disabled={refusalBusy}
                onClick={() => { setRefusalBusy(true); void executeFinish(pendingRefusal, true).finally(() => setRefusalBusy(false)); }}
                title="Skip the unsaved-work check and finish the graph anyway (unmerged work is lost)">Force</button>
              <button className="sm" data-keep="" disabled={refusalBusy} onClick={() => setPendingRefusal(null)}>Keep</button>
            </div>
          </div>
        )}
        <div className="sb-foot">
          <div className="foot-row">
            <button type="button" className="foot-btn" onClick={(e) => p.onOpenSettings(e.currentTarget)}><Icon.Gear /> Settings</button>
            <button type="button" className="foot-btn" aria-label="Keyboard shortcuts" title="Keyboard shortcuts (?)" onClick={() => p.onOpenShortcuts?.()}><span aria-hidden="true" style={{ fontWeight: 700 }}>?</span> Shortcuts</button>
            <NotifyButton notify={p.notify} history={p.notifications} />
          </div>
          {p.notify.hint && <div className="foot-note" role="status">{p.notify.hint}</div>}
        </div>
      </div>
    </nav>
  );

}
