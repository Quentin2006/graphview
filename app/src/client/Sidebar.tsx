import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, projectApi, type BrowseResult, type GraphSummary, type ProjectSummary } from "./api.ts";
import { finishedCount } from "./status.ts";
import { sortGraphs } from "./sidebarOrder.ts";

/* ---- Inline SVG icons (stroke = currentColor; sized by svg.ic in styles.css) ---- */
const Svg = ({ children }: { children: ReactNode }) => (
  <svg className="ic" viewBox="0 0 16 16" aria-hidden="true">{children}</svg>
);
export const Icon = {
  Logo: () => <Svg><circle cx="3.5" cy="8" r="1.8" /><circle cx="12.5" cy="3.5" r="1.8" /><circle cx="12.5" cy="12.5" r="1.8" /><path d="M5.2 7.2 10.8 4.3M5.2 8.8l5.6 2.9" /></Svg>,
  Chevron: () => <Svg><path d="m6 3.5 4.5 4.5L6 12.5" /></Svg>,
  Folder: () => <Svg><path d="M1.8 4.6c0-.7.5-1.2 1.2-1.2h3l1.4 1.6H13c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2-1.2H3c-.7 0-1.2-.5-1.2-1.2V4.6Z" /></Svg>,
  Plus: () => <Svg><path d="M8 3v10M3 8h10" /></Svg>,
  FolderPlus: () => <Svg><path d="M1.8 4.6c0-.7.5-1.2 1.2-1.2h3l1.4 1.6H13c.7 0 1.2.5 1.2 1.2v5.8c0 .7-.5 1.2-1.2-1.2H3c-.7 0-1.2-.5-1.2-1.2V4.6Z" /><path d="M8 7.4v3.2M6.4 9h3.2" /></Svg>,
  Trash: () => <Svg><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.2c0 .4.4.8.8.8h4.2c.4 0 .8-.4.8-.8l.6-8.2M6.8 7v3.8M9.2 7v3.8" /></Svg>,
  X: () => <Svg><path d="m4 4 8 8M12 4l-8 8" /></Svg>,
  Play: () => <Svg><path d="M5 3.2v9.6L12.5 8 5 3.2Z" /></Svg>,
  Pause: () => <Svg><path d="M5.5 3.5v9M10.5 3.5v9" /></Svg>,
  Check: () => <Svg><path d="m3 8.5 3.2 3.2L13 5" /></Svg>,
  Reopen: () => <Svg><path d="M3.5 7.5a4.5 4.5 0 1 1 .8 3.3M3.5 4v3.5H7" /></Svg>,
  Reset: () => <Svg><path d="M3 7.5a4.5 4.5 0 0 1 8.6-1.8M13 8.5a4.5 4.5 0 0 1-8.6 1.8M13 4v3.5h-3M3 12V8.5h3" /></Svg>,
  Up: () => <Svg><path d="M8 13V3.5M4 7l4-3.5L12 7" /></Svg>,
  Home: () => <Svg><path d="M2.5 7.6 8 3l5.5 4.6M4 6.8v5.7c0 .4.3.7.7.7h6.6c.4 0 .7-.3.7-.7V6.8" /></Svg>,
  Gear: () => <Svg><g transform="scale(.6667)" strokeWidth="2.4"><path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z" /></g></Svg>,
  Bell: () => <Svg><path d="M4 11V7a4 4 0 0 1 8 0v4l1.2 1.5H2.8L4 11ZM6.7 14.3a1.4 1.4 0 0 0 2.6 0" /></Svg>,
  BellOff: () => <Svg><path d="M4 11V7c0-.5.1-1 .3-1.4M6 3.3A4 4 0 0 1 12 7v4l1.2 1.5H5M6.7 14.3a1.4 1.4 0 0 0 2.6 0M2 2l12 12" /></Svg>,
  PanelLeft: () => <Svg><rect x="2" y="3" width="12" height="10" rx="2" /><path d="M6 3v10" /></Svg>,
  Sparkle: () => <Svg><path d="M8 2.2c.4 2.9 1.9 4.4 4.8 4.8-2.9.4-4.4 1.9-4.8 4.8-.4-2.9-1.9-4.4-4.8-4.8C6.1 6.6 7.6 5.1 8 2.2ZM12.6 11.2c.2 1 .6 1.4 1.6 1.6-1 .2-1.4.6-1.6 1.6-.2-1-.6-1.4-1.6-1.6 1-.2 1.4-.6 1.6-1.6Z" /></Svg>,
};

const errText = (e: unknown) => (e instanceof ApiError ? e.errors.join("; ") : e instanceof Error ? e.message : String(e));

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
  projects: ProjectSummary[];
  /** Graph lists per project id; undefined = not loaded yet. */
  graphsByProject: Record<string, GraphSummary[] | undefined>;
  expanded: Record<string, boolean>;
  current: { projectId: string; name: string | null } | null;
  onToggle: (projectId: string) => void;
  onOpen: (projectId: string, graphName: string) => void;
  onProjectAdded: (p: ProjectSummary) => void;
  onProjectRemoved: (projectId: string) => void;
  onGraphDeleted: (projectId: string, graphName: string) => void;
  /** Enter the "new graph" draft state for a project. */
  onNewGraph: (projectId: string) => void;
  /** Optional notification when Finish or Reopen changes a graph's status. */
  onGraphStatusChanged?: (projectId: string, name: string, status: string) => void;
  /** Open graph's activity; null when no graph is open. `rows` are by urgency, `done` is collapsed by default. */
  activity: { graph: string; rows: ActivityRow[]; done: ActivityRow[] } | null;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  /** Rail indicator: something failed / needs the user in any graph. */
  railAlert: "failed" | "attention" | null;
  onOpenSettings: () => void;
  notify: { state: NotifyState; hint: string; onToggle: () => void };
}

const baseName = (p: string) => p.split("/").filter(Boolean).pop() ?? "/";

function AddProject({ onAdded, onCancel }: { onAdded: (p: ProjectSummary) => void; onCancel: () => void }) {
  const [listing, setListing] = useState<BrowseResult | null>(null);
  const [input, setInput] = useState("");
  const [hidden, setHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [browseError, setBrowseError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const seq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);

  const go = useCallback(async (target: string | undefined, showHidden: boolean) => {
    const id = ++seq.current;
    setLoading(true); setBrowseError("");
    try {
      const r = await api.browse(target, showHidden);
      if (id !== seq.current) return; // a newer navigation superseded this one
      setListing(r); setInput(r.path);
      if (listRef.current) listRef.current.scrollTop = 0;
    } catch (e) {
      if (id !== seq.current) return;
      setBrowseError(errText(e)); // keep the last good listing
    } finally {
      if (id === seq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void go(undefined, false);
    return () => { seq.current++; };
  }, [go]);

  const add = async () => {
    if (busy || !listing) return;
    setBusy(true); setError("");
    try { onAdded(await api.addProject(listing.path)); }
    catch (e) { setError(errText(e)); }
    finally { setBusy(false); }
  };
  const name = listing ? baseName(listing.path) : "";
  return (
    <form className="newg picker" onSubmit={(e) => { e.preventDefault(); void add(); }}
      onKeyDown={(e) => { if (e.key === "Escape") onCancel(); }}>
      <label>Add project</label>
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
      <div className="dirs" ref={listRef} aria-busy={loading}>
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
      {listing && loading && <div className="pstat">Loading…</div>}
      {browseError && <div className="errors">{browseError}</div>}
      <div className="row">
        <button type="button" className="sm" onClick={onCancel}>Cancel</button>
        <button type="submit" className="primary sm" disabled={busy || !listing} title={listing?.path}>
          {busy ? "Adding…" : listing ? `Add this folder: ${name}` : "Add this folder"}
        </button>
      </div>
      {error && <div className="errors">{error}</div>}
    </form>
  );
}

function graphDot(g: GraphSummary): string {
  if (g.invalid || (g.counts.failed ?? 0) > 0) return "var(--failed)";
  if (g.status === "running") return "var(--running)";
  if (g.status === "done") return "var(--done)";
  return "var(--waiting)";
}

function graphStatusText(g: GraphSummary): string {
  if (g.invalid) return "invalid";
  const failed = g.counts.failed ?? 0;
  if (failed > 0) return `${failed} failed`;
  if (g.draft || g.status === "draft") return "draft";
  if (g.status === "attention") return "needs you";
  if (g.status === "done") {
    const finished = finishedCount(g.counts);
    return finished > 0 ? `${finished} done` : "done";
  }
  return g.status;
}

function GraphRow({ g, active, onOpen, onDelete, onFinish, onReset, onReopen }: {
  g: GraphSummary; active: boolean; onOpen: () => void; onDelete: () => Promise<void>;
  /** Returns previous status. May throw ApiError with `unsaved` property. */
  onFinish: (force?: boolean) => Promise<string>;
  onReset: (force?: boolean) => Promise<string>;
  onReopen: () => Promise<string>;
}) {
  type ConfirmMode = "" | "delete" | "finish" | "reset";
  const [confirming, setConfirming] = useState<ConfirmMode>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [unsaved, setUnsaved] = useState<UnsavedItem[]>([]);
  const finished = g.status === "finished";
  
  /** Run an action; if it fails with an ApiError that carries unsaved items, show them and let the user decide whether to force. */
  const run = async <T extends unknown>(fn: (force?: boolean) => Promise<T>, clearOnSuccess: boolean): Promise<T | null> => {
    setBusy(true); setError(""); setUnsaved([]);
    try {
      const r = await fn();
      if (clearOnSuccess) setConfirming("");
      return r;
    } catch (e) {
      const ae = e instanceof ApiError ? e : null;
      const items: UnsavedItem[] | undefined = ae ? (ae as unknown as { unsaved?: UnsavedItem[] }).unsaved : undefined;
      if (items?.length) {
        setUnsaved(items);
        // Remember which action was being attempted so we can show the right confirm box
        const prev = confirming || (finished ? "reset" : "finish");
        setConfirming(prev as ConfirmMode);
      } else {
        setError(errText(e)); setConfirming("");
      }
      return null;
    } finally { setBusy(false); }
  };
  
  const del = () => run(onDelete, true).catch(() => {});
  const finish = (force?: boolean) => run(() => onFinish(force), true);
  const reset = (force?: boolean) => run(() => onReset(force), true);
  const reopen = () => run(onReopen, false).catch(() => {});
  
  const sub = g.invalid ? (g.error ?? "invalid graph") : graphStatusText(g);
  const tip = [g.goal || g.name, g.needYou > 0 ? `${g.needYou} need you` : "", g.invalid ? sub : ""].filter(Boolean).join("\n");
  
  const renderConfirmBox = (mode: ConfirmMode) => {
    const isFinish = mode === "finish";
    const isReset = mode === "reset";
    const title = isFinish
      ? <>Finish "{g.name}"? Its containers will be stopped.</>
      : isReset
        ? <>Reset run for "{g.name}"? All lane clones and gv branches will be deleted (graph.json kept).</>
        : <>Delete "{g.name}"?</>;
    const label = isFinish ? "Finish" : isReset ? "Reset" : "Delete";
    const btnClass = isFinish || isReset ? "primary" : "danger";
    const action = isFinish ? finish : isReset ? reset : del;
    return (
      <div className="trow confirm" onClick={(e) => e.stopPropagation()}>
        <div className="confirmbox">
          <span title={g.name}>{title}</span>
          {unsaved.length > 0 && (
            <details open className="unsaved" style={{ margin: "4px 0", fontSize: 12 }}>
              <summary>{unsaved.length} item(s) with unmerged work</summary>
              <ul style={{ margin: 0, paddingLeft: 16 }}>
                {unsaved.map((u, i) => <li key={i}>{u.kind}: {u.name} — {u.detail}</li>)}
              </ul>
            </details>
          )}
          <button className={"sm " + btnClass} disabled={busy}
            onClick={() => void action()}
            title={unsaved.length > 0 ? "Proceed anyway (deletes unmerged work)" : undefined}>
            {busy ? "…" : label}
          </button>
          {unsaved.length > 0 && (
            <button className="sm primary" disabled={busy}
              onClick={() => void action(true)}
              title="Skip guard and force delete">Force</button>
          )}
          <button className="sm" disabled={busy} onClick={() => setConfirming("")}>Keep</button>
        </div>
      </div>
    );
  };
  
  if (confirming) return renderConfirmBox(confirming);
  return (
    <>
      <div className={"trow" + (active ? " active" : "") + (finished ? " finished" : "")} onClick={onOpen} title={tip}>
        <span className={"sdot " + g.status} style={{ background: graphDot(g) }} />
        <div className="tbody">
          <div className="tname">{g.name}</div>
          <div className={"tsub" + (g.invalid ? " bad" : "")}>{sub}</div>
        </div>
        {g.needYou > 0 && <span className="bang hide-on-hover" title={`${g.needYou} need you`} aria-label={`${g.needYou} need you`}>!</span>}
        <span className="acts graph-acts" onClick={(e) => e.stopPropagation()}>
          {finished ? (
            <>
              <button className="iconbtn hov" title="Reopen graph" aria-label={`Reopen graph ${g.name}`} disabled={busy}
                onClick={() => void reopen()}><Icon.Reopen /></button>
              <button className="iconbtn hov" title="Reset run (delete lanes/branches, keep graph.json)" aria-label={`Reset run for graph ${g.name}`} disabled={busy}
                onClick={() => { setError(""); setConfirming("reset"); }}><Icon.Reset /></button>
            </>
          ) : (
            <button className="iconbtn hov" title="Finish graph (stop its containers)" aria-label={`Finish graph ${g.name}`} disabled={busy}
              onClick={() => { setError(""); setConfirming("finish"); }}><Icon.Check /></button>
          )}
          <button className="iconbtn danger del" title="Delete graph" aria-label={`Delete graph ${g.name}`}
            onClick={(e) => { e.stopPropagation(); setError(""); setConfirming("delete"); }}><Icon.Trash /></button>
        </span>
      </div>
      {error && <div className="errors">{error}</div>}
    </>
  );
}

function ProjectNode({ project, graphs, open, current, onToggle, onOpen, onRemoved, onNewGraph, onGraphDeleted, onStatusChanged }: {
  project: ProjectSummary; graphs: GraphSummary[] | undefined; open: boolean;
  current: SidebarProps["current"]; onToggle: () => void; onOpen: (name: string) => void; onRemoved: () => void;
  onNewGraph: () => void; onGraphDeleted: (name: string) => void; onStatusChanged?: (name: string, status: string) => void;
}) {
  const [removing, setRemoving] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const client = projectApi(project.id);
  /** Local status overrides: the parent's summary poll may not include the new status immediately. */
  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const sorted = useMemo(() => (graphs
    ? sortGraphs(graphs.map((g) => (overrides[g.name] ? { ...g, status: overrides[g.name]! } : g)))
    : undefined), [graphs, overrides]);
  const applyStatus = (name: string, status: string) => {
    setOverrides((o) => ({ ...o, [name]: status }));
    onStatusChanged?.(name, status);
  };
  const remove = async () => {
    setBusy(true); setError("");
    try { await api.removeProject(project.id); onRemoved(); }
    catch (e) { setError(errText(e)); setRemoving(false); }
    finally { setBusy(false); }
  };
  return (
    <div>
      <div className={"prow" + (open ? " open" : "") + (project.missing ? " missing" : "")} onClick={onToggle}
        title={project.path + (project.missing ? " (folder is missing)" : "")}>
        <span className="chev"><Icon.Chevron /></span>
        <Icon.Folder />
        <span className="pname">{project.name}</span>
        <span className="acts" onClick={(e) => e.stopPropagation()}>
          {!project.isDefault && (
            <button className="iconbtn danger hov" title="Remove project" aria-label={`Remove project ${project.name}`}
              onClick={() => { setError(""); setRemoving(true); }}><Icon.Trash /></button>
          )}
          <button className="iconbtn hov" title="New graph" aria-label={`New graph in ${project.name}`} disabled={project.missing}
            onClick={onNewGraph}><Icon.Plus /></button>
        </span>
      </div>
      {removing && (
        <div className="pconfirm">
          <div>Remove "{project.name}" from Graphview? Its folder and graphs stay on disk.</div>
          <div className="row">
            <button className="sm" disabled={busy} onClick={() => setRemoving(false)}>Cancel</button>
            <button className="danger sm" disabled={busy} onClick={() => void remove()}>{busy ? "Removing…" : "Remove"}</button>
          </div>
        </div>
      )}
      {error && <div className="errors">{error}</div>}
      {open && (
        <div className="pchildren">
          {project.missing && <div className="sb-note">Folder not found: {project.path}</div>}
          {sorted === undefined && !project.missing && <div className="sb-note">Loading…</div>}
          {sorted?.length === 0 && <div className="sb-note">No graphs yet</div>}
          {sorted?.map((g) => (
            <GraphRow key={g.name} g={g} active={current?.projectId === project.id && current.name === g.name}
              onOpen={() => onOpen(g.name)} onDelete={async () => { await client.deleteGraph(g.name); onGraphDeleted(g.name); }}
              onFinish={async (force) => { const r = await client.finishGraph(g.name, { force }); applyStatus(g.name, "finished"); return r.previousStatus; }}
              onReset={async (force) => { const r = await client.resetRun(g.name, { force }); applyStatus(g.name, r.previousStatus === "finished" ? "paused" : r.previousStatus); return r.previousStatus; }}
              onReopen={async () => { const r = await client.reopenGraph(g.name); applyStatus(g.name, r.status); return r.status; }} />
          ))}
        </div>
      )}
    </div>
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
      <div className="sb-head" title={activity.graph}><span>Activity</span></div>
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

function NotifyButton({ notify, iconOnly }: { notify: SidebarProps["notify"]; iconOnly?: boolean }) {
  const { state } = notify;
  const label = state === "on" ? "Notifications on (click to turn off)"
    : state === "blocked" ? "Notifications blocked" : "Turn on notifications";
  return (
    <button type="button" className={`iconbtn bell ${state}` + (iconOnly ? " rail-btn" : "")} aria-pressed={state === "on"}
      aria-label={label} title={notify.hint ? `${label}: ${notify.hint}` : label} onClick={notify.onToggle}>
      {state === "on" ? <Icon.Bell /> : <Icon.BellOff />}
    </button>
  );
}

export function Sidebar(p: SidebarProps) {
  const [adding, setAdding] = useState(false);
  const { collapsed } = p;
  const draftProject = p.current?.projectId ?? p.projects.find((x) => !x.missing)?.id ?? null;
  const alertTip = p.railAlert === "failed" ? "Something failed in one of your graphs"
    : p.railAlert === "attention" ? "Something needs you" : "";
  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";
  return (
    <nav id="inbox" className={"sidebar" + (collapsed ? " collapsed" : "")} aria-label="Projects and activity">
      <div className="sb-brand">
        {!collapsed && <span className="brand-name"><Icon.Logo /> Graphview</span>}
        <button type="button" className="iconbtn sb-toggle" aria-expanded={!collapsed} aria-label={toggleLabel}
          title={`${toggleLabel}${alertTip ? ` · ${alertTip}` : ""} (Ctrl/Cmd+B)`} onClick={p.onToggleCollapsed}>
          {collapsed ? <><span className="t-logo"><Icon.Logo /></span><span className="t-panel"><Icon.PanelLeft /></span></> : <Icon.PanelLeft />}
          {collapsed && p.railAlert && <span className={"raildot " + p.railAlert} aria-hidden="true" />}
        </button>
      </div>
      {collapsed && (
        <div className="sb-rail">
          <button type="button" className="iconbtn rail-btn" title="New graph" aria-label="New graph"
            disabled={!draftProject} onClick={() => draftProject && p.onNewGraph(draftProject)}><Icon.Plus /></button>
          <div className="rail-spacer" />
          <NotifyButton notify={p.notify} iconOnly />
          <button type="button" className="iconbtn rail-btn" title="Settings" aria-label="Settings" onClick={p.onOpenSettings}><Icon.Gear /></button>
        </div>
      )}
      <div className="sb-body" hidden={collapsed}>
        <div className="sb-scroll">
          <div className="sb-head">
            <span>Projects</span>
            <button className="iconbtn" title="Add project" aria-label="Add project" onClick={() => setAdding((a) => !a)}><Icon.FolderPlus /></button>
          </div>
          {adding && <AddProject onCancel={() => setAdding(false)} onAdded={(proj) => { setAdding(false); p.onProjectAdded(proj); }} />}
          {p.projects.map((proj) => (
            <ProjectNode key={proj.id} project={proj} graphs={p.graphsByProject[proj.id]}
              open={!!p.expanded[proj.id]} current={p.current}
              onToggle={() => p.onToggle(proj.id)} onOpen={(n) => p.onOpen(proj.id, n)}
              onRemoved={() => p.onProjectRemoved(proj.id)}
              onNewGraph={() => p.onNewGraph(proj.id)} onGraphDeleted={(n) => p.onGraphDeleted(proj.id, n)}
              onStatusChanged={(n, status) => p.onGraphStatusChanged?.(proj.id, n, status)} />
          ))}
          {!p.projects.length && <div className="sb-note">No projects</div>}
          {p.activity && <ActivitySection key={p.activity.graph} activity={p.activity} />}
        </div>
        <div className="sb-foot">
          <div className="foot-row">
            <button type="button" className="foot-btn" onClick={p.onOpenSettings}><Icon.Gear /> Settings</button>
            <NotifyButton notify={p.notify} />
          </div>
          {p.notify.hint && <div className="foot-note" role="status">{p.notify.hint}</div>}
        </div>
      </div>
    </nav>
  );
}
