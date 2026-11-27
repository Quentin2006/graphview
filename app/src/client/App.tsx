import { useCallback, useEffect, useState } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import type { LiveRunState, NodeStatus } from "../shared/runstate.ts";
import { api, ApiError, type GraphData, type GraphSummary } from "./api.ts";
import { Canvas, type Selection } from "./Canvas.tsx";
import { ArchitectPanel, NodePanel } from "./Panels.tsx";
import { ST } from "./status.ts";

const LIVE_KIND_COLOR: Record<string, string> = {
  question: "var(--you)", held: "var(--you)", failed: "var(--failed)",
};

function NewGraph({ onCreated }: { onCreated: (name: string) => void }) {
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const create = async () => {
    if (busy) return;
    setBusy(true); setError("");
    try {
      const r = await api.createGraph(name.trim(), goal.trim());
      setName(""); setGoal(""); onCreated(r.name);
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    } finally { setBusy(false); }
  };
  return (
    <div className="newg" onClick={(e) => e.stopPropagation()}>
      <label>New graph</label>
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

export function App() {
  const [graphs, setGraphs] = useState<GraphSummary[]>([]);
  const [name, setName] = useState<string | null>(null);
  const [data, setData] = useState<GraphData | null>(null);
  const [live, setLive] = useState<LiveRunState | null>(null);
  const [sel, setSel] = useState<Selection>({ type: "architect" });
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState("");

  const refreshGraphs = useCallback(async () => {
    setGraphs(await api.graphs());
  }, []);
  const refresh = useCallback(async () => {
    if (!name) return;
    try { setData(await api.graph(name)); }
    catch (e) { setError(String(e)); }
  }, [name]);

  useEffect(() => {
    const poll = () => { if (document.visibilityState !== "hidden") void refreshGraphs().catch(() => {}); };
    poll();
    const id = setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => { clearInterval(id); document.removeEventListener("visibilitychange", poll); };
  }, [refreshGraphs]);

  useEffect(() => {
    if (!name) return;
    const ctl = new AbortController();
    setLive(null);
    api.graph(name, ctl.signal).then(setData).catch((e) => { if (!ctl.signal.aborted) setError(String(e)); });
    return () => ctl.abort();
  }, [name]);

  useEffect(() => {
    if (!name || !data?.live) return;
    const es = new EventSource(api.runStream(name));
    es.addEventListener("state", (e) => setLive(JSON.parse((e as MessageEvent).data) as LiveRunState | null));
    return () => es.close();
  }, [name, Boolean(data?.live)]);

  useEffect(() => {
    if (!data) return;
    if (sel.type === "node" && !data.graph.nodes.some((n) => n.id === sel.id)) setSel({ type: "architect" });
  }, [data, sel]);

  const select = (s: Selection) => { setSel(s); setMenu(false); };
  const openGraph = (graphName: string) => {
    setName(graphName); setData(null); setLive(null); select({ type: "architect" }); setError("");
  };
  const created = (graphName: string) => { openGraph(graphName); void refreshGraphs().catch(() => {}); };

  if (error) return <div className="empty">Could not load: {error}</div>;
  if (!name || !data) return <div className="empty">No graphs yet. <NewGraph onCreated={created} /></div>;

  const { graph, proposal } = data;
  const statuses: Record<string, NodeStatus> = Object.fromEntries(
    graph.nodes.map((n) => [n.id, live?.nodes[n.id]?.status ?? "waiting"]),
  );
  const running = Object.values(statuses).filter((s) => s === "running").length;
  const isRunning = live?.status === "running";
  const toggleRun = async () => {
    try {
      if (isRunning) await api.pause(name); else await api.run(name);
      await refresh();
    } catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
  };
  const inbox = live?.inbox.filter((i) => !i.resolved) ?? [];
  const nodeById = (id: string) => graph.nodes.find((n) => n.id === id);
  const finished = graph.nodes.filter((n) => statuses[n.id] === "done");

  let panel;
  if (sel.type === "node" && nodeById(sel.id)) {
    const node = nodeById(sel.id)!;
    panel = <NodePanel key={graph.name + node.id} graph={graph} node={node} status={statuses[node.id]}
      live={live?.nodes[node.id] ?? null} inbox={inbox.filter((i) => i.node === node.id)}
      onAction={() => void refresh()} onBack={() => select({ type: "architect" })} />;
  } else {
    panel = <ArchitectPanel key={graph.name} graph={graph} proposal={proposal ?? null}
      hasArchitect={data.architect !== false} onRefresh={() => void refresh()}
      onApprove={async () => { await api.approve(graph.name); await refresh(); }}
      onDiscard={async () => { await api.discard(graph.name); await refresh(); }} />;
  }

  return (
    <div style={{ display: "contents" }} onClick={() => setMenu(false)}>
      <header>
        <strong>◈ Graphview</strong>
        <span className="switch" onClick={(e) => { e.stopPropagation(); setMenu((m) => !m); }}>
          <b>{graph.name}</b> ▾
          {menu && (
            <div className="gmenu" onClick={(e) => e.stopPropagation()}>
              {graphs.map((g) => (
                <div key={g.name} className={"gi" + (g.name === name ? " cur" : "")} onClick={() => openGraph(g.name)}>
                  <b>{g.name}</b><span>{g.status}{g.needYou ? ` · ${g.needYou} need you` : ""}</span>
                </div>
              ))}
              <NewGraph onCreated={created} />
            </div>
          )}
        </span>
        <span className="pill" title="nodes run in the project folder; review with git diff">{live?.status ?? "not run yet"} · {running}/{graph.parallelCap} running</span>
        <span className="goal">Goal: <b>{graph.goal}</b></span>
        <span className="pill ver">v{graph.version} · {inbox.length + (proposal ? 1 : 0)} waiting on you</span>
        <button className={"sm" + (isRunning ? "" : " primary")} onClick={() => void toggleRun()} disabled={!graph.nodes.length}>
          {isRunning ? "⏸ Pause" : live ? "▶ Resume run" : "▶ Run graph"}
        </button>
        <button className="sm primary" onClick={() => select({ type: "architect" })}>◈ Architect</button>
      </header>
      <main>
        <nav id="inbox">
          <h3>Needs you · {inbox.length + (proposal ? 1 : 0)}</h3>
          {proposal && (
            <div className="item" style={{ borderLeftColor: "var(--arch)" }} onClick={() => select({ type: "architect" })}>
              <div className="k" style={{ color: "var(--arch)" }}>proposal</div>
              <div className="n">Architect</div>
              <div className="p">Proposal v{proposal.graph.version} · {proposal.graph.nodes.length} nodes — review it</div>
            </div>
          )}
          {inbox.map((it) => (
            <div key={it.id} className={"item" + (sel.type === "node" && sel.id === it.node ? " sel" : "")}
              style={{ borderLeftColor: LIVE_KIND_COLOR[it.kind] ?? "var(--you)" }}
              onClick={() => select({ type: "node", id: it.node })}>
              <div className="k">{it.kind === "held" ? "held command" : it.kind}</div>
              <div className="n">{nodeById(it.node)?.title ?? it.node}</div>
              <div className="p">{it.text.slice(0, 120)}</div>
            </div>
          ))}
          {!inbox.length && !proposal && <div className="meta">Nothing waiting on you.</div>}
          <h3>Recently finished</h3>
          {finished.map((n) => (
            <div key={n.id} className={"item" + (sel.type === "node" && sel.id === n.id ? " sel" : "")}
              style={{ borderLeftColor: ST.done.color, opacity: 0.75 }} onClick={() => select({ type: "node", id: n.id })}>
              <div className="k" style={{ color: ST.done.color }}>done</div>
              <div className="n">{n.title}</div>
              <div className="p">{[...n.output.files, "summary"].join(", ")}</div>
            </div>
          ))}
        </nav>
        <ReactFlowProvider key={graph.name}>
          <Canvas graph={graph} statuses={statuses} selection={sel} onSelect={select} />
        </ReactFlowProvider>
        {panel}
      </main>
    </div>
  );
}
