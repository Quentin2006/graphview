import { useCallback, useEffect, useState } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import type { Graph } from "../shared/types.ts";
import type { NodeStatus } from "../shared/runstate.ts";
import { inboxItems, type InboxItem } from "../shared/inbox.ts";
import { api, type GraphData, type GraphSummary } from "./api.ts";
import { Canvas, type Selection } from "./Canvas.tsx";
import { ArchitectPanel, EdgePanel, NodePanel } from "./Panels.tsx";
import { ST } from "./status.ts";

const KIND_COLOR: Record<InboxItem["kind"], string> = {
  question: "var(--you)", "spec issue": "var(--you)", "held command": "var(--you)",
  checkpoint: "var(--check)", failed: "var(--failed)", "graph change": "var(--arch)", proposal: "var(--arch)",
};

function summaryLine(g: GraphSummary) {
  if (g.invalid) return `⚠ invalid: ${g.error ?? "unreadable"}`;
  return g.needYou ? `${g.status} · ${g.needYou} need you` : g.status;
}

export function App() {
  const [project, setProject] = useState("");
  const [graphs, setGraphs] = useState<GraphSummary[]>([]);
  const [name, setName] = useState<string | null>(null);
  const [data, setData] = useState<GraphData | null>(null);
  const [sel, setSel] = useState<Selection>(() => {
    const h = location.hash.slice(1);
    return h ? { type: "node", id: h } : { type: "architect" };
  });
  const [menu, setMenu] = useState(false);
  const [error, setError] = useState("");

  const refreshList = useCallback(() => api.graphs().then(setGraphs), []);

  useEffect(() => {
    api.project().then((p) => setProject(p.name));
    api.graphs().then((l) => {
      setGraphs(l);
      setName((cur) => cur ?? (l.find((g) => g.status === "running" && !g.invalid) ?? l.find((g) => !g.invalid))?.name ?? null);
    }).catch((e) => setError(String(e)));
  }, []);
  useEffect(() => {
    if (!name) return;
    const ctl = new AbortController(); // a slow response for a previous graph must not overwrite this one
    api.graph(name, ctl.signal).then(setData).catch((e) => {
      if (!ctl.signal.aborted) setError(String(e));
    });
    return () => ctl.abort();
  }, [name]);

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
    setData(next);
    refreshList();
  }, [refreshList]);

  if (error) return <div className="empty">Could not load: {error}</div>;
  if (!data || !name) return <div className="empty">Loading…</div>;
  const { graph, runstate } = data;
  const status = (id: string): NodeStatus => runstate?.nodes[id]?.status ?? "waiting";
  const inbox = runstate ? inboxItems(runstate) : [];
  const running = graph.nodes.filter((n) => status(n.id) === "running").length;
  const others = graphs.filter((g) => g.name !== name && g.needYou > 0).length;
  const finished = graph.nodes
    .filter((n) => status(n.id) === "done")
    .sort((a, b) => (runstate?.nodes[b.id]?.finishedAt ?? "").localeCompare(runstate?.nodes[a.id]?.finishedAt ?? ""));
  const nodeById = (id: string) => graph.nodes.find((n) => n.id === id);
  const select = (s: Selection) => { setSel(s); setMenu(false); };

  let panel;
  if (sel.type === "node" && nodeById(sel.id)) {
    const n = nodeById(sel.id)!;
    panel = <NodePanel key={graph.name + n.id} graph={graph} node={n} status={status(n.id)}
      convo={runstate?.conversations[n.id] ?? []} onSave={save} onBack={() => select({ type: "architect" })} />;
  } else if (sel.type === "edge" && nodeById(sel.from) && nodeById(sel.to)) {
    panel = <EdgePanel graph={graph} from={nodeById(sel.from)!} to={nodeById(sel.to)!} status={status(sel.from)}
      onOpen={(id) => select({ type: "node", id })} onBack={() => select({ type: "architect" })} />;
  } else {
    panel = <ArchitectPanel graph={graph} runstate={runstate} />;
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
                  onClick={() => { if (g.invalid) return; setName(g.name); setData(null); select({ type: "architect" }); }}>
                  <b>{g.name}</b><span>{summaryLine(g)}</span>
                </div>
              ))}
              <div className="gi muted">+ New graph in {project}</div>
              <div className="gi muted">⌂ All projects…</div>
            </div>
          )}
        </span>
        <span className="pill" title={`worktree: ${project}.graphs/${graph.name}`}>⎇ {runstate?.branch ?? `graph/${graph.name}`} · own worktree</span>
        <span className="goal">Goal: <b>{graph.goal}</b></span>
        <span className="pill ver">v{graph.version} · {running}/{graph.parallelCap} running · {inbox.length} waiting on you</span>
        <span className="pill" title="graphs with items waiting on you">other graphs: {others}{others > 0 && " ⚠"}</span>
        <button className="sm">⏸ Pause all</button>
        <button className="sm primary" onClick={() => select({ type: "architect" })}>◈ Architect</button>
        <span className="pill ok" title="graph default model; nodes can override">● {graph.defaultModel ?? "no model"} ▾</span>
      </header>
      <main>
        <nav id="inbox">
          <h3>Needs you · {inbox.length}</h3>
          {inbox.map((it, i) => {
            const isArch = it.nodeId === null;
            const selected = isArch ? sel.type === "architect" : sel.type === "node" && sel.id === it.nodeId;
            const c = KIND_COLOR[it.kind];
            return (
              <div key={i} className={"item" + (selected ? " sel" : "")} style={{ borderLeftColor: c }}
                onClick={() => select(isArch ? { type: "architect" } : { type: "node", id: it.nodeId! })}>
                <div className="k" style={{ color: c }}>{it.kind}</div>
                <div className="n">{isArch ? "Architect" : nodeById(it.nodeId!)?.title}</div>
                <div className="p">{it.preview}</div>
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
        </nav>
        <ReactFlowProvider key={name}>
          <Canvas graph={graph} runstate={runstate} selection={sel} onSelect={select} />
        </ReactFlowProvider>
        {panel}
      </main>
    </div>
  );
}
