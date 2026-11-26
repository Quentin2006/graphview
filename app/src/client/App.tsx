import { useCallback, useEffect, useState } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import type { Graph } from "../shared/types.ts";
import type { LiveRunState, NodeStatus } from "../shared/runstate.ts";
import { inboxItems, type InboxItem } from "../shared/inbox.ts";
import { api, ApiError, type CrossInboxItem, type GraphData, type GraphSummary, type ProjectView, type Proposal } from "./api.ts";
import { Canvas, type Selection } from "./Canvas.tsx";
import { ArchitectPanel, EdgePanel, NodePanel } from "./Panels.tsx";
import { ST } from "./status.ts";

const KIND_COLOR: Record<InboxItem["kind"], string> = {
  question: "var(--you)", "spec issue": "var(--you)", "held command": "var(--you)",
  checkpoint: "var(--check)", failed: "var(--failed)", "graph change": "var(--arch)", proposal: "var(--arch)",
};
const LIVE_KIND_COLOR: Record<string, string> = {
  question: "var(--you)", held: "var(--you)", "spec-issue": "var(--you)", failed: "var(--failed)",
  checkpoint: "var(--check)", rerun: "var(--stale)",
};
const LIVE_KIND_LABEL: Record<string, string> = {
  question: "question", held: "held command", "spec-issue": "spec issue", failed: "failed",
  checkpoint: "checkpoint", rerun: "re-run?",
};

function summaryLine(g: GraphSummary) {
  if (g.invalid) return `⚠ invalid: ${g.error ?? "unreadable"}`;
  return g.needYou ? `${g.status} · ${g.needYou} need you` : g.status;
}
const progress = (g: GraphSummary) => {
  const total = Object.values(g.counts).reduce((n, v) => n + v, 0);
  return `${g.counts.done ?? 0}/${total} done`;
};
const activity = (g: GraphSummary) => g.lastActivity ? new Date(g.lastActivity).toLocaleString() : "no activity yet";

export type Preview = { graph: Graph; change: Record<string, "added" | "changed" | "removed"> };

/** The proposal drawn on top of the current graph: removed nodes stay visible, greyed out. */
function previewOf(current: Graph, proposal: Proposal): Preview {
  const old = new Map(current.nodes.map((n) => [n.id, n]));
  const next = new Map(proposal.graph.nodes.map((n) => [n.id, n]));
  const change: Preview["change"] = {};
  for (const n of proposal.graph.nodes) {
    const o = old.get(n.id);
    if (!o) change[n.id] = "added";
    else if (JSON.stringify(o) !== JSON.stringify(n)) change[n.id] = "changed";
  }
  const removed = current.nodes.filter((n) => !next.has(n.id));
  for (const n of removed) change[n.id] = "removed";
  return { graph: { ...proposal.graph, nodes: [...proposal.graph.nodes, ...removed] }, change };
}

function NewGraph({ projectId, project, onCreated }: { projectId: string; project: string; onCreated: (name: string) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const create = async () => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await api.createGraphFor(projectId, name.trim(), goal.trim());
      setName("");
      setGoal("");
      onCreated(r.name);
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="newg" onClick={(e) => e.stopPropagation()}>
      <label>New graph in {project}</label>
      <input className="txt" value={name} placeholder="name (letters, digits, - _)" onChange={(e) => setName(e.target.value)} />
      <textarea value={goal} placeholder="Goal: what should this graph build?" onChange={(e) => setGoal(e.target.value)} />
      <div className="btns">
        <button className="primary sm" disabled={busy || !name.trim() || !goal.trim()} onClick={() => void create()}>
          {busy ? "Starting the Architect…" : "Create graph"}
        </button>
      </div>
      {error && <div className="errors">{error}</div>}
    </div>
  );
}

function GraphCard({ projectId, g, onOpen, onUnarchive }: {
  projectId: string; g: GraphSummary; onOpen: (projectId: string, name: string) => void; onUnarchive: (projectId: string, name: string) => void;
}) {
  return (
    <div className={"gcard" + (g.invalid ? " bad" : "")} onClick={() => { if (!g.invalid) onOpen(projectId, g.name); }}>
      <div className="t"><b>{g.name}</b>{g.draft && <span className="tag">draft</span>}{g.invalid && <span className="tag bad">⚠ invalid</span>}{g.archived && <span className="tag">archived</span>}</div>
      <div className="goal">{g.goal}</div>
      <div className="meta">{summaryLine(g)} · {progress(g)} · {activity(g)}</div>
      {g.error && <div className="meta bad">{g.error}</div>}
      {g.archived && <button className="sm" onClick={(e) => { e.stopPropagation(); onUnarchive(projectId, g.name); }}>Unarchive</button>}
    </div>
  );
}

export function App() {
  const [projectId, setProjectId] = useState<string | null>(null);
  const [project, setProject] = useState("");
  const [projects, setProjects] = useState<ProjectView[]>([]);
  const [home, setHome] = useState(true);
  const [graphs, setGraphs] = useState<GraphSummary[]>([]);
  const [name, setName] = useState<string | null>(null);
  const [data, setData] = useState<GraphData | null>(null);
  const [sel, setSel] = useState<Selection>(() => {
    const h = location.hash.slice(1);
    return h ? { type: "node", id: h } : { type: "architect" };
  });
  const [menu, setMenu] = useState(false);
  const [preview, setPreview] = useState(false);
  const [error, setError] = useState("");
  /** Phase 3 live run state, streamed over SSE; null when the graph has never run (or no run doc yet). */
  const [live, setLive] = useState<LiveRunState | null>(null);
  const [inboxScope, setInboxScope] = useState<"this" | "all">("this");
  const [allInbox, setAllInbox] = useState<CrossInboxItem[]>([]);
  const [adding, setAdding] = useState(false);
  const [addPath, setAddPath] = useState("");

  const refreshProjects = useCallback(async () => {
    const { projects: list, inbox } = await api.poll();
    setProjects(list);
    setAllInbox(inbox);
    return list;
  }, []);

  const refresh = useCallback(async () => {
    if (!name) return;
    try {
      const [d] = await Promise.all([api.graph(name), refreshProjects()]);
      setData(d);
    } catch (e) {
      setError(String(e));
    }
  }, [name, refreshProjects]);

  // One poll for home and graph views, paused while the tab is hidden.
  useEffect(() => {
    const poll = () => { if (document.visibilityState !== "hidden") void refreshProjects().catch(() => {}); };
    poll();
    const id = setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", poll); };
  }, [refreshProjects]);

  useEffect(() => {
    if (home || !name) return;
    const ctl = new AbortController(); // a slow response for a previous graph must not overwrite this one
    setLive(null);
    api.graph(name, ctl.signal).then(setData).catch((e) => {
      if (!ctl.signal.aborted) setError(String(e));
    });
    return () => ctl.abort();
  }, [name, projectId, home]);

  // The run stream attaches only once a run doc exists (data.live non-null); Run refreshes it.
  useEffect(() => {
    if (home || !name || !data?.live) return;
    const es = new EventSource(api.runStream(name));
    es.addEventListener("state", (e) => setLive(JSON.parse((e as MessageEvent).data) as LiveRunState | null));
    return () => es.close();
  }, [home, name, Boolean(data?.live)]);

  useEffect(() => {
    if (!data?.proposal && preview) setPreview(false);
  }, [data?.proposal, preview]);

  // A selected node or edge that no longer exists falls back to the Architect.
  useEffect(() => {
    if (!data) return;
    const has = (id: string) => data.graph.nodes.some((n) => n.id === id);
    if ((sel.type === "node" && !has(sel.id)) ||
        (sel.type === "edge" && !data.graph.edges.some((e) => e.from === sel.from && e.to === sel.to)))
      setSel({ type: "architect" });
  }, [data, sel]);

  const save = useCallback(async (g: Graph) => {
    const next = await api.save(g);
    setData((cur) => (cur ? { ...cur, ...next } : next)); // keep proposal/architect from the last GET
    void refreshProjects().catch(() => {});
  }, [refreshProjects]);

  const select = (s: Selection) => { setSel(s); setMenu(false); };
  const openGraph = (pid: string, graphName: string) => {
    api.setProject(pid);
    setProjectId(pid);
    setProject(projects.find((p) => p.id === pid)?.name ?? "");
    setGraphs(projects.find((p) => p.id === pid)?.graphs ?? []);
    setName(graphName);
    setHome(false);
    setData(null);
    setLive(null);
    setInboxScope("this");
    select({ type: "architect" });
    setError("");
  };
  const goHome = () => {
    setHome(true);
    setMenu(false);
    void refreshProjects().catch(() => {});
  };
  const created = (pid: string, n: string) => { select({ type: "architect" }); openGraph(pid, n); void refreshProjects().catch(() => {}); };
  const unarchive = async (pid: string, n: string) => {
    try { await api.unarchiveFor(pid, n); await refreshProjects(); } catch (e) { setError(String(e)); }
  };
  const add = async () => {
    try {
      await api.addProject(addPath.trim());
      setAddPath("");
      setAdding(false);
      await refreshProjects();
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    }
  };

  if (error) return <div className="empty">Could not load: {error}</div>;

  // ---- home screen: projects with their graph cards -----------------------------------
  if (home) {
    return (
      <div className="home">
        <header>
          <strong>◈ Graphview</strong>
          <span className="goal">Projects — pick a graph to open it</span>
          <button className="sm primary" onClick={() => setAdding((a) => !a)}>+ Add project</button>
        </header>
        <div className="homebody">
          {adding && (
            <div className="addp">
              <label>Absolute path to a project directory</label>
              <input className="txt" value={addPath} placeholder="/path/to/project" onChange={(e) => setAddPath(e.target.value)} />
              <div className="btns">
                <button className="primary sm" disabled={!addPath.trim()} onClick={() => void add()}>Add project</button>
                <button className="sm" onClick={() => setAdding(false)}>Cancel</button>
              </div>
            </div>
          )}
          {projects.map((p) => (
            <section className="proj" key={p.id}>
              <h2>{p.name} <small>{p.path}</small></h2>
              {p.graphs.length === 0 && p.archived.length === 0 && <div className="meta">No graphs yet.</div>}
              <div className="cards">
                {p.graphs.map((g) => <GraphCard key={g.name} projectId={p.id} g={g} onOpen={openGraph} onUnarchive={unarchive} />)}
              </div>
              <NewGraph projectId={p.id} project={p.name} onCreated={(n) => created(p.id, n)} />
              {p.archived.length > 0 && (
                <details className="arch">
                  <summary>Archived ({p.archived.length})</summary>
                  <div className="cards">
                    {p.archived.map((g) => <GraphCard key={g.name} projectId={p.id} g={g} onOpen={openGraph} onUnarchive={unarchive} />)}
                  </div>
                </details>
              )}
            </section>
          ))}
        </div>
      </div>
    );
  }

  if (!name) return <div className="empty">No graphs here. <button onClick={goHome}>All projects</button></div>;
  if (!data) return <div className="empty">Loading…</div>;
  const { graph, runstate, proposal } = data;
  const status = (id: string): NodeStatus => live?.nodes[id]?.status ?? runstate?.nodes[id]?.status ?? "waiting";
  const running = graph.nodes.filter((n) => status(n.id) === "running").length;
  const isRunning = live?.status === "running";
  const toggleRun = async () => {
    try {
      if (isRunning) await api.pause(name); else await api.run(name);
      await refresh();
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    }
  };
  const fork = async () => {
    const next = window.prompt("Name for the fork", `${name}-fork`);
    if (!next?.trim()) return;
    try {
      await api.fork(name, next.trim());
      await refreshProjects();
      openGraph(projectId!, next.trim());
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    }
  };
  const archive = async () => {
    if (!window.confirm(`Archive "${name}"? You can unarchive it later from the home screen.`)) return;
    try {
      await api.archive(name);
      goHome();
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    }
  };
  // Live inbox items when a run exists; the sample runstate's mock items otherwise.
  const mockInbox: InboxItem[] = !live && runstate ? inboxItems(runstate) : [];
  const liveInbox = live?.inbox.filter((i) => !i.resolved) ?? [];
  const inboxCount = mockInbox.length + liveInbox.length;
  const others = allInbox.filter((i) => i.projectId !== projectId || i.graph !== name).length;
  const finished = graph.nodes
    .filter((n) => status(n.id) === "done")
    .sort((a, b) => (live?.nodes[b.id]?.finishedAt ?? runstate?.nodes[b.id]?.finishedAt ?? "").localeCompare(live?.nodes[a.id]?.finishedAt ?? runstate?.nodes[a.id]?.finishedAt ?? ""));
  const nodeById = (id: string) => graph.nodes.find((n) => n.id === id);
  const previewData = preview && proposal ? previewOf(graph, proposal) : null;

  let panel;
  if (previewData) {
    panel = (
      <aside>
        <div className="ph">
          <h2>◈ Proposal preview</h2>
          <div className="meta">
            v{proposal!.graph.version} · <span className="add">added</span> · <span className="chg">changed</span> · <span className="del">removed</span> · nothing is saved until you Apply
          </div>
          <div className="btns"><button className="sm" onClick={() => setPreview(false)}>Exit preview</button></div>
        </div>
        <div id="convo">
          <ul className="diff">
            {proposal!.diff.map((l, i) => <li key={i} className={l[0] === "+" ? "add" : l[0] === "~" ? "chg" : l[0] === "-" ? "del" : ""}>{l}</li>)}
          </ul>
          {(proposal!.stale?.length || proposal!.rerun?.length) && (
            <div className="msg sys">will go stale: {(proposal!.stale ?? []).join(", ") || "none for consumers"}{proposal!.rerun?.length ? ` · re-run: ${proposal!.rerun.join(", ")}` : ""}</div>
          )}
        </div>
        <div className="composer"><div className="btns">
          <button className="primary" onClick={() => { void api.approve(name).then(() => { setPreview(false); return refresh(); }).catch((e) => setError(String(e))); }}>Apply</button>
          <button onClick={() => { void api.discard(name).then(() => { setPreview(false); return refresh(); }).catch((e) => setError(String(e))); }}>Discard</button>
        </div></div>
      </aside>
    );
  } else if (sel.type === "node" && nodeById(sel.id)) {
    const n = nodeById(sel.id)!;
    panel = <NodePanel key={graph.name + n.id} graph={graph} node={n} status={status(n.id)}
      convo={runstate?.conversations[n.id] ?? []}
      live={live?.nodes[n.id] ?? null}
      inbox={(live?.inbox ?? []).filter((i) => i.node === n.id)}
      onAction={() => void refresh()}
      onSave={save} onBack={() => select({ type: "architect" })} />;
  } else if (sel.type === "edge" && nodeById(sel.from) && nodeById(sel.to)) {
    panel = <EdgePanel graph={graph} from={nodeById(sel.from)!} to={nodeById(sel.to)!} status={status(sel.from)}
      onOpen={(id) => select({ type: "node", id })} onBack={() => select({ type: "architect" })} />;
  } else {
    panel = (
      <ArchitectPanel
        key={graph.name}
        graph={graph}
        proposal={proposal ?? null}
        previewing={preview}
        hasArchitect={data.architect !== false}
        onRefresh={() => void refresh()}
        onShow={() => setPreview((p) => !p)}
        onApprove={async () => {
          const r = await api.approve(graph.name);
          await refresh();
          return { committed: r.committed, reason: r.reason };
        }}
        onDiscard={async () => {
          await api.discard(graph.name);
          setPreview(false);
          await refresh();
        }}
      />
    );
  }

  return (
    <div style={{ display: "contents" }} onClick={() => setMenu(false)}>
      <header>
        <strong>◈ Graphview</strong>
        <span className="switch" onClick={(e) => { e.stopPropagation(); setMenu((m) => !m); }}>
          {project} ▸ <b>{graph.name}</b> ▾
          {menu && (
            <div className="gmenu" onClick={(e) => e.stopPropagation()}>
              {graphs.map((g) => (
                <div key={g.name} className={"gi" + (g.name === name ? " cur" : "")}
                  style={g.invalid ? { opacity: 0.6, cursor: "not-allowed" } : undefined}
                  onClick={() => { if (g.invalid) return; openGraph(projectId!, g.name); }}>
                  <b>{g.name}</b><span>{summaryLine(g)}</span>
                </div>
              ))}
              {projectId && <NewGraph projectId={projectId} project={project} onCreated={(n) => created(projectId, n)} />}
              <div className="gi muted" onClick={goHome}>⌂ All projects…</div>
            </div>
          )}
        </span>
        <span className="pill" title={`graph branch ${live?.branch || `graph/${graph.name}`}; nodes run in their own worktrees`}>⎇ {live?.branch || runstate?.branch || `graph/${graph.name}`} · {live ? live.status : "not run yet"}</span>
        <span className="goal">Goal: <b>{graph.goal}</b></span>
        <span className="pill ver">v{graph.version} · {running}/{graph.parallelCap} running · {inboxCount} waiting on you</span>
        <button className="pill" title="items waiting on you elsewhere" onClick={(e) => { e.stopPropagation(); setInboxScope("all"); }}>other graphs: {others}{others > 0 && " ⚠"}</button>
        <button className="sm" onClick={() => void fork()}>⑂ Fork</button>
        <button className="sm" onClick={() => void archive()}>Archive</button>
        <button className={"sm" + (isRunning ? "" : " primary")} onClick={() => void toggleRun()} disabled={!graph.nodes.length}>
          {isRunning ? "⏸ Pause" : live ? "▶ Resume run" : "▶ Run graph"}
        </button>
        <button className="sm primary" onClick={() => select({ type: "architect" })}>◈ Architect</button>
        <span className="pill ok" title="graph default model; nodes can override">● {graph.defaultModel ?? "no model"} ▾</span>
      </header>
      <main>
        <nav id="inbox">
          <div className="scope">
            <button className={"sm" + (inboxScope === "this" ? " primary" : "")} onClick={() => setInboxScope("this")}>This graph</button>
            <button className={"sm" + (inboxScope === "all" ? " primary" : "")} onClick={() => setInboxScope("all")}>All graphs</button>
          </div>
          {inboxScope === "all" ? (
            <>
              <h3>Needs you · {allInbox.length}</h3>
              {allInbox.map((it) => (
                <div key={it.projectId + it.graph + it.id} className="item" style={{ borderLeftColor: LIVE_KIND_COLOR[it.kind] ?? "var(--you)" }}
                  onClick={() => openGraph(it.projectId, it.graph)}>
                  <div className="k">{it.kind}</div>
                  <div className="n">{it.project} ▸ {it.graph}</div>
                  <div className="p">{it.text.slice(0, 120)}</div>
                </div>
              ))}
              {!allInbox.length && <div className="meta">Nothing waiting on you in any project.</div>}
            </>
          ) : (
            <>
              <h3>Needs you · {inboxCount + (proposal ? 1 : 0)}</h3>
              {proposal && (
                <div className="item" style={{ borderLeftColor: KIND_COLOR.proposal }} onClick={() => select({ type: "architect" })}>
                  <div className="k" style={{ color: KIND_COLOR.proposal }}>proposal</div>
                  <div className="n">Architect</div>
                  <div className="p">Proposal v{proposal.graph.version} · {proposal.graph.nodes.length} nodes — review it</div>
                </div>
              )}
              {mockInbox.map((it, i) => {
                const isArch = it.nodeId === null;
                const selected = isArch ? sel.type === "architect" : sel.type === "node" && sel.id === it.nodeId;
                const c = KIND_COLOR[it.kind];
                return (
                  <div key={"m" + i} className={"item" + (selected ? " sel" : "")} style={{ borderLeftColor: c }}
                    onClick={() => select(isArch ? { type: "architect" } : { type: "node", id: it.nodeId! })}>
                    <div className="k" style={{ color: c }}>{it.kind}</div>
                    <div className="n">{isArch ? "Architect" : nodeById(it.nodeId!)?.title}</div>
                    <div className="p">{it.preview}</div>
                  </div>
                );
              })}
              {liveInbox.map((it) => {
                const selected = sel.type === "node" && sel.id === it.node;
                const c = LIVE_KIND_COLOR[it.kind] ?? "var(--you)";
                return (
                  <div key={it.id} className={"item" + (selected ? " sel" : "")} style={{ borderLeftColor: c }}
                    onClick={() => select({ type: "node", id: it.node })}>
                    <div className="k" style={{ color: c }}>{LIVE_KIND_LABEL[it.kind] ?? it.kind}</div>
                    <div className="n">{nodeById(it.node)?.title ?? it.node}</div>
                    <div className="p">{it.kind === "failed" ? (it.text.split("\n")[0] ?? "").slice(0, 120) : it.text.slice(0, 120)}</div>
                  </div>
                );
              })}
              <h3>Recently finished</h3>
              {finished.map((n) => (
                <div key={n.id} className={"item" + (sel.type === "node" && sel.id === n.id ? " sel" : "")}
                  style={{ borderLeftColor: ST.done.color, opacity: 0.75 }} onClick={() => select({ type: "node", id: n.id })}>
                  <div className="k" style={{ color: ST.done.color }}>done</div>
                  <div className="n">{n.title}</div>
                  <div className="p">{[...n.output.files, "summary"].join(", ")}</div>
                </div>
              ))}
            </>
          )}
        </nav>
        <ReactFlowProvider key={projectId + name}>
          <Canvas graph={previewData?.graph ?? graph}
            runstate={previewData ? null : (live
              ? {
                  graph: name, status: live.status === "running" ? "running" : live.status === "done" ? "done" : "draft",
                  branch: live.branch,
                  nodes: Object.fromEntries(Object.entries(live.nodes).map(([id, n]) => [id, { status: n.status, finishedAt: n.finishedAt }])),
                  architect: [], conversations: {},
                }
              : runstate)}
            selection={sel}
            onSelect={select} change={previewData?.change ?? null} />
        </ReactFlowProvider>
        {panel}
      </main>
    </div>
  );
}
