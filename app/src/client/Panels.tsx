import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { LiveInboxItem, LiveNode, NodeStatus } from "../shared/runstate.ts";
import type { ArchItem, StreamEvent } from "../shared/arch.ts";
import { api, ApiError, type Proposal } from "./api.ts";
import { ST } from "./status.ts";

function Errors({ errors }: { errors: string[] }) {
  return errors.length ? <ul className="errors">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null;
}

/** Live transcript over SSE: snapshot first, then item/delta/remove/busy. */
export function useConversationStream(url: string, onSettled: () => void) {
  const [items, setItems] = useState<ArchItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(true);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  useEffect(() => {
    setItems([]);
    setBusy(false);
    if (!url) return;
    const es = new EventSource(url);
    const data = <T,>(e: MessageEvent): T => JSON.parse(e.data) as T;
    const upsert = (item: ArchItem) =>
      setItems((prev) => {
        const i = prev.findIndex((p) => p.id === item.id);
        return i < 0 ? [...prev, item] : prev.map((p) => (p.id === item.id ? item : p));
      });
    es.addEventListener("snapshot", (e) => {
      const x = data<Extract<StreamEvent, { type: "snapshot" }>>(e);
      setItems(x.items);
      setBusy(x.busy);
      if (!x.busy) settled.current();
    });
    es.addEventListener("item", (e) => {
      const x = data<Extract<StreamEvent, { type: "item" }>>(e);
      upsert(x.item);
      if (x.item.kind === "tool" && x.item.name === "propose_graph" && x.item.status !== "running") settled.current();
    });
    es.addEventListener("delta", (e) => {
      const x = data<Extract<StreamEvent, { type: "delta" }>>(e);
      setItems((prev) => prev.map((p) => (p.id === x.id && p.kind === "ai" ? { ...p, text: p.text + x.text } : p)));
    });
    es.addEventListener("remove", (e) => {
      const x = data<Extract<StreamEvent, { type: "remove" }>>(e);
      setItems((prev) => prev.filter((p) => p.id !== x.id));
    });
    es.addEventListener("busy", (e) => {
      const x = data<Extract<StreamEvent, { type: "busy" }>>(e);
      setBusy(x.busy);
      if (!x.busy) settled.current();
    });
    es.onopen = () => setConnected(true);
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [url]);

  return { items, busy, connected };
}

function ArchLine({ item }: { item: ArchItem }) {
  switch (item.kind) {
    case "user": return <div className="msg user">{item.text}</div>;
    case "ai": return <div className="msg ai">{item.text}</div>;
    case "sys": return <div className="msg sys">{item.text}</div>;
    case "tool":
      return <div className={"tool" + (item.status === "error" ? " bad" : "")} title={item.result ?? ""}>
        ⚙ {item.summary}<span className="ts">{item.status === "running" ? " · running" : item.status === "error" ? " · error" : ""}</span>
      </div>;
  }
}

export function ArchitectPanel({ graph, proposal, hasArchitect, onApprove, onDiscard, onRefresh }: {
  graph: Graph;
  proposal: Proposal | null;
  hasArchitect: boolean;
  onApprove: () => Promise<void>;
  onDiscard: () => Promise<void>;
  onRefresh: () => void;
}) {
  const { items, busy, connected } = useConversationStream(hasArchitect ? api.architectStream(graph.name) : "", onRefresh);
  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const convo = useRef<HTMLDivElement>(null);
  useEffect(() => { const c = convo.current; if (c) c.scrollTop = c.scrollHeight; }, [items, proposal]);

  const act = async (fn: () => Promise<void>, ok: string) => {
    setActing(true); setNotice(""); setError("");
    try { await fn(); setNotice(ok); }
    catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
    finally { setActing(false); }
  };
  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true); setError("");
    try { await api.architectMessage(graph.name, t); setText(""); }
    catch (e) { setError(e instanceof ApiError ? e.errors.join("; ") : String(e)); }
    finally { setSending(false); }
  };

  return (
    <aside>
      <div className="ph">
        <h2>◈ Architect</h2>
        <div className="meta">
          Designs the graph · v{graph.version} · {graph.nodes.length} nodes ·{" "}
          {hasArchitect ? (connected ? (busy ? "thinking…" : "idle") : "reconnecting…") : "no Architect"}
        </div>
      </div>
      <div id="convo" ref={convo}>
        {items.length === 0 && <div className="msg sys">{busy ? "The Architect is reading the project…" : "Send a message to plan your graph."}</div>}
        {items.map((it) => <ArchLine key={it.id} item={it} />)}
        {proposal && (
          <div className="card arch">
            <h4>Proposal v{proposal.graph.version} · {proposal.graph.nodes.length} nodes · {proposal.graph.edges.length} edges</h4>
            <ul>{proposal.diff.map((l, i) => <li key={i} className={l[0] === "+" ? "add" : l[0] === "~" ? "chg" : l[0] === "-" ? "del" : ""}>{l}</li>)}</ul>
            <div className="btns">
              <button className="primary sm" disabled={acting} onClick={() => void act(onApprove, "Applied. Review git diff and commit it yourself.")}>Apply</button>
              <button className="sm" disabled={acting} onClick={() => void act(onDiscard, "Proposal discarded.")}>Discard</button>
            </div>
          </div>
        )}
        {notice && <div className="msg sys">{notice}</div>}
        <Errors errors={[error]} />
      </div>
      <div className="composer">
        <textarea value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          placeholder="Talk to the Architect: ask why, request changes, re-plan…" />
        <div className="btns"><button className="primary" disabled={!hasArchitect || sending || !text.trim()} onClick={() => void send()}>Send</button></div>
      </div>
    </aside>
  );
}

export function NodePanel({ graph, node, status, live, inbox, onAction, onBack }: {
  graph: Graph; node: GraphNode; status: NodeStatus; live: LiveNode | null;
  inbox: LiveInboxItem[]; onAction: () => void; onBack: () => void;
}) {
  const [answer, setAnswer] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const st = ST[status];
  const hasSession = (live?.conversationId ?? 0) !== 0;
  const stream = useConversationStream(hasSession ? api.nodeStream(graph.name, node.id) : "", onAction);

  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true); setErrors([]);
    try { await fn(); setAnswer(""); onAction(); }
    catch (e) { setErrors(e instanceof ApiError ? e.errors : [String(e)]); }
    finally { setBusy(false); }
  };
  const open = (kind: LiveInboxItem["kind"]) => inbox.find((i) => !i.resolved && i.kind === kind);
  const question = open("question");
  const held = open("held");
  const failed = open("failed");

  let composer: ReactNode;
  if (question) {
    composer = <>
      <div className="card you" style={{ margin: 8 }}><h4>? {question.text}</h4></div>
      <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer…" />
      <div className="btns">
        <button className="primary" disabled={busy || !answer.trim()}
          onClick={() => void act(() => api.answer(graph.name, node.id, question.taskId!, answer.trim()))}>Send answer</button>
      </div>
    </>;
  } else if (held) {
    composer = <>
      <div className="card you" style={{ margin: 8 }}><h4>⛔ Wants to run</h4><code>{held.text}</code></div>
      <div className="btns">
        <button className="primary" disabled={busy} onClick={() => void act(() => api.decideHeld(graph.name, node.id, held.taskId!, true))}>Allow once</button>
        <button className="danger" disabled={busy} onClick={() => void act(() => api.decideHeld(graph.name, node.id, held.taskId!, false))}>Deny</button>
      </div>
    </>;
  } else if (status === "failed" || failed) {
    composer = <>
      {live?.failure && <div className="card fail" style={{ margin: 8 }}><h4>Failed</h4>{live.failure}</div>}
      <div className="btns">
        <button className="primary" disabled={busy} onClick={() => void act(() => api.retryNode(graph.name, node.id))}>Retry node</button>
      </div>
    </>;
  } else if (status === "running") {
    composer = <div className="msg sys">Running… {stream.busy ? "" : "(idle)"}</div>;
  } else {
    composer = <div className="msg sys">{status === "done" ? (live?.summary ? `Done: ${live.summary}` : "Done.") : status}</div>;
  }

  return (
    <aside>
      <div className="ph">
        <span className="back" onClick={onBack}>← Architect</span>
        <h2>{node.title}</h2>
        <div className="meta"><b style={{ color: st.color }}>{st.label}</b></div>
        <div className="contract">
          <div><h5>Input contract</h5><ul>{node.input.files.length ? node.input.files.map((f) => <li key={f}>{f}</li>) : <li>Goal and requirements</li>}</ul></div>
          <div><h5>Output contract</h5><ul>{[...node.output.files, "summary"].map((f) => <li key={f}>{f}</li>)}</ul>
            <div style={{ marginTop: 4 }}>check: <code>{node.output.check ?? "(none)"}</code></div></div>
        </div>
        <details><summary>Prompt</summary><div>{node.prompt}</div></details>
      </div>
      {hasSession
        ? <div id="convo">
          {stream.items.length === 0 && <div className="msg sys">{stream.connected ? "Starting the session…" : "reconnecting…"}</div>}
          {stream.items.map((it) => <ArchLine key={it.id} item={it} />)}
        </div>
        : <div id="convo"><div className="msg sys">The node has not started yet.</div></div>}
      <div className="composer">{composer}<Errors errors={errors} /></div>
    </aside>
  );
}
