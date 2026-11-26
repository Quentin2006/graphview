import { useEffect, useRef, useState, type ReactNode } from "react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { ConvItem, LiveInboxItem, LiveNode, NodeStatus, RunState } from "../shared/runstate.ts";
import type { ArchItem, StreamEvent } from "../shared/arch.ts";
import { api, ApiError, type Proposal } from "./api.ts";
import { Conversation, rich } from "./Conversation.tsx";
import { ST } from "./status.ts";

export type Save = (g: Graph) => Promise<void>;

const MODELS = ["graph default", "opus-5.5", "sonnet-5.5", "haiku-5.5", "gpt-6.2", "deepseek-v4.1"];

function Errors({ errors }: { errors: string[] }) {
  return errors.length ? <ul className="errors">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null;
}

const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

// ---- conversation stream (phase-2 pattern, shared by the Architect and node panels) -----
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
      // The proposal file is written while propose_graph runs; fetch it when the call settles.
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
    es.onerror = () => setConnected(false); // EventSource reconnects and resends a snapshot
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
      return (
        <div className={"tool" + (item.status === "error" ? " bad" : "")} title={item.result ?? ""}>
          ⚙ {item.summary}
          <span className="ts">{item.status === "running" ? " · running" : item.status === "error" ? " · error" : ""}</span>
        </div>
      );
  }
}

export function ArchitectPanel({ graph, proposal, previewing, hasArchitect, onApprove, onDiscard, onShow, onRefresh }: {
  graph: Graph;
  proposal: Proposal | null;
  hasArchitect: boolean;
  previewing: boolean;
  onApprove: () => Promise<{ committed: boolean; reason?: string }>;
  onDiscard: () => Promise<void>;
  onShow: () => void;
  onRefresh: () => void;
}) {
  const { items, busy, connected } = useConversationStream(hasArchitect ? api.architectStream(graph.name) : "", onRefresh);
  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const convo = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const c = convo.current;
    if (c) c.scrollTop = c.scrollHeight;
  }, [items, proposal]);

  const send = async () => {
    const t = text.trim();
    if (!t || sending) return;
    setSending(true);
    setError("");
    try {
      await api.architectMessage(graph.name, t);
      setText("");
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    } finally {
      setSending(false);
    }
  };

  const apply = async () => {
    setActing(true);
    setNotice("");
    setError("");
    try {
      const r = await onApprove();
      setNotice(r.committed ? "Applied and committed to git." : `Applied. ${r.reason ?? "Not committed."}`);
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    } finally {
      setActing(false);
    }
  };

  const discard = async () => {
    setActing(true);
    setNotice("");
    setError("");
    try {
      await onDiscard();
      setNotice("Proposal discarded; the Architect was told.");
    } catch (e) {
      setError(e instanceof ApiError ? e.errors.join("; ") : String(e));
    } finally {
      setActing(false);
    }
  };

  const toolCalls = items.filter((i) => i.kind === "tool").length;

  return (
    <aside>
      <div className="ph">
        <h2>◈ Architect</h2>
        <div className="meta">
          Designs and edits the graph · v{graph.version} · {graph.nodes.length} nodes ·{" "}
          {hasArchitect ? (connected ? (busy ? "thinking…" : "idle") : "reconnecting…") : "no Architect yet"}
          {toolCalls > 0 && <> · {toolCalls} tool calls</>}
        </div>
      </div>
      <div id="convo" ref={convo}>
        {items.length === 0 && (
          <div className="msg sys">
            {hasArchitect
              ? busy ? "The Architect is reading the project…" : "Send a message to start planning."
              : "This graph has no Architect (it was created before phase 2). Create a new graph to plan with the Architect."}
          </div>
        )}
        {items.map((it) => <ArchLine key={it.id} item={it} />)}
        {proposal && (
          <div className="card arch">
            <h4>Proposal v{proposal.graph.version} · {proposal.graph.nodes.length} nodes · {proposal.graph.edges.length} edges</h4>
            <ul>{proposal.diff.map((l, i) => <li key={i} className={l[0] === "+" ? "add" : l[0] === "~" ? "chg" : l[0] === "-" ? "del" : ""}>{l}</li>)}</ul>
            {(proposal.stale?.length || proposal.rerun?.length) ? (
              <div style={{ fontSize: 12, color: "var(--stale)" }}>
                will go stale: {(proposal.stale ?? []).join(", ") || "none for consumers"}
                {proposal.rerun?.length ? ` · re-run: ${proposal.rerun.join(", ")}` : ""}
              </div>
            ) : null}
            <div className="btns">
              <button className="primary sm" disabled={acting} onClick={apply}>Apply</button>
              <button className="sm" onClick={onShow}>{previewing ? "Hide preview" : "Show on graph"}</button>
              <button className="sm" disabled={acting} onClick={discard}>Discard</button>
            </div>
          </div>
        )}
        {notice && <div className="msg sys">{notice}</div>}
        {error && <Errors errors={[error]} />}
      </div>
      <div className="composer">
        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(); } }}
          placeholder="Talk to the Architect: ask why, request changes, re-plan…"
        />
        <div className="btns"><button className="primary" disabled={!hasArchitect || sending || !text.trim()} onClick={() => void send()}>Send</button></div>
      </div>
    </aside>
  );
}

// ---- Node --------------------------------------------------------------
type Mode = "view" | "prompt" | "contracts";

function ArchLines({ items }: { items: ArchItem[] }) {
  return <>{items.map((it) => <ArchLine key={it.id} item={it} />)}</>;
}

export function NodePanel({ graph, node, status, convo, live, inbox, onAction, onSave, onBack }: {
  graph: Graph; node: GraphNode; status: NodeStatus; convo: ConvItem[];
  /** Phase 3 live record; null for a graph that has never run (the old sample runstate). */
  live: LiveNode | null;
  /** This node's open inbox items (questions, held commands, spec issues). */
  inbox: LiveInboxItem[];
  onAction: () => void;
  onSave: Save; onBack: () => void;
}) {
  const [mode, setMode] = useState<Mode>("view");
  const [errors, setErrors] = useState<string[]>([]);
  const [answer, setAnswer] = useState("");
  const [notes, setNotes] = useState("");
  const [busy, setBusy] = useState(false);
  const [prompt, setPrompt] = useState(node.prompt);
  const [inp, setInp] = useState(node.input.files.join("\n"));
  const [outp, setOutp] = useState(node.output.files.join("\n"));
  const [check, setCheck] = useState(node.output.check ?? "");
  const st = ST[status];
  const hasSession = (live?.conversationId ?? 0) !== 0;
  const stream = useConversationStream(hasSession ? api.nodeStream(graph.name, node.id) : "", onAction);

  const update = async (patch: (n: GraphNode) => GraphNode) => {
    const next: Graph = { ...graph, nodes: graph.nodes.map((n) => (n.id === node.id ? patch(structuredClone(n)) : n)) };
    try {
      await onSave(next);
      setErrors([]);
      setMode("view");
    } catch (e) {
      setErrors(e instanceof ApiError ? e.errors : [String(e)]);
    }
  };
  const cancel = () => { setMode("view"); setErrors([]); setPrompt(node.prompt); setInp(node.input.files.join("\n")); setOutp(node.output.files.join("\n")); setCheck(node.output.check ?? ""); };

  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(true);
    setErrors([]);
    try {
      await fn();
      setAnswer("");
      onAction();
    } catch (e) {
      setErrors(e instanceof ApiError ? e.errors : [String(e)]);
    } finally {
      setBusy(false);
    }
  };

  const open = (kind: LiveInboxItem["kind"]) => inbox.find((i) => !i.resolved && i.kind === kind);
  const question = open("question");
  const held = open("held");
  const spec = open("spec-issue");
  const checkpoint = open("checkpoint");
  const rerun = open("rerun");

  let composer: ReactNode;
  if (status === "waiting" && mode === "prompt") {
    composer = (
      <div className="editor">
        <label>Prompt</label>
        <textarea style={{ font: "inherit" }} value={prompt} onChange={(e) => setPrompt(e.target.value)} rows={4} />
        <div className="btns">
          <button className="primary" onClick={() => update((n) => ({ ...n, prompt }))}>Save</button>
          <button onClick={cancel}>Cancel</button>
        </div>
        <Errors errors={errors} />
      </div>
    );
  } else if (status === "waiting" && mode === "contracts") {
    composer = (
      <div className="editor">
        <label>Input files (one per line)</label>
        <textarea value={inp} onChange={(e) => setInp(e.target.value)} />
        <label>Output files (one per line)</label>
        <textarea value={outp} onChange={(e) => setOutp(e.target.value)} />
        <label>Check command</label>
        <input className="txt" value={check} onChange={(e) => setCheck(e.target.value)} placeholder="(none)" />
        <div className="btns">
          <button className="primary" onClick={() => update((n) => ({
            ...n,
            input: { files: lines(inp) },
            output: { files: lines(outp), summary: true, ...(check.trim() ? { check: check.trim() } : {}) },
          }))}>Save</button>
          <button onClick={cancel}>Cancel</button>
        </div>
        <Errors errors={errors} />
      </div>
    );
  } else if (status === "waiting") {
    composer = (
      <>
        <div className="btns">
          <button onClick={() => setMode("prompt")}>Edit prompt</button>
          <button onClick={() => setMode("contracts")}>Edit contracts</button>
          <button onClick={() => update((n) => ({ ...n, checkpoint: !n.checkpoint }))}>Toggle ⛳ checkpoint</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (rerun) {
    composer = (
      <>
        <div className="card check" style={{ margin: 8 }}>
          <h4>⟳ Re-run?</h4>{rerun.text}
          {live?.staleReason && <div style={{ fontSize: 12, marginTop: 4 }}>{live.staleReason}</div>}
        </div>
        <div className="btns">
          <button className="primary" disabled={busy} onClick={() => void act(() => api.decideRerun(graph.name, node.id, true))}>Yes, re-run</button>
          <button disabled={busy} onClick={() => void act(() => api.decideRerun(graph.name, node.id, false))}>Skip</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (checkpoint) {
    composer = (
      <>
        <div className="card check" style={{ margin: 8 }}>
          <h4>⛳ Checkpoint — ready to hand off</h4>
          <div>{checkpoint.text}</div>
          <ul>{(checkpoint.files ?? live?.outputFiles ?? []).map((f) => <li key={f}><code>{f}</code></li>)}</ul>
          <div className="btns">
            <button className="primary" disabled={busy} onClick={() => void act(() => api.approveCheckpoint(graph.name, node.id))}>Approve &amp; hand off</button>
          </div>
        </div>
        <label>Notes for a re-run</label>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What should change before it flows on?" />
        <div className="btns">
          <button disabled={busy || !notes.trim()} onClick={() => void act(() => api.sendBackCheckpoint(graph.name, node.id, notes))}>Send back with notes</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (status === "done" && node.checkpoint && live?.checkpointApproved) {
    composer = (
      <>
        <div className="card check" style={{ margin: 8 }}>
          <h4>⛳ Approved checkpoint</h4>
          {live.summary && <div>{live.summary}</div>}
          <ul>{(live.outputFiles ?? []).map((f) => <li key={f}><code>{f}</code></li>)}</ul>
        </div>
        <label>Notes to send it back with</label>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="What should change?" />
        <div className="btns">
          <button disabled={busy || !notes.trim()} onClick={() => void act(() => api.sendBackCheckpoint(graph.name, node.id, notes))}>Send back with notes</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (question) {
    composer = (
      <>
        <div className="card you" style={{ margin: 8 }}>
          <h4>? {question.text}</h4>
        </div>
        <textarea value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="Your answer…" />
        <div className="btns">
          <button className="primary" disabled={busy || !answer.trim()}
            onClick={() => void act(() => api.answer(graph.name, node.id, question.taskId!, answer.trim()))}>Send answer</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (held) {
    composer = (
      <>
        <div className="card you" style={{ margin: 8 }}>
          <h4>⛔ Wants to run</h4><code>{held.text}</code>
        </div>
        <div className="btns">
          <button className="primary" disabled={busy} onClick={() => void act(() => api.decideHeld(graph.name, node.id, held.taskId!, true))}>Allow once</button>
          <button className="danger" disabled={busy} onClick={() => void act(() => api.decideHeld(graph.name, node.id, held.taskId!, false))}>Deny</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (spec) {
    composer = (
      <>
        <div className="card you" style={{ margin: 8 }}>
          <h4>⚑ Spec issue</h4>{spec.text}
          <div style={{ fontSize: 12, marginTop: 4 }}>The Architect has been told and can propose a graph fix.</div>
        </div>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Notes to continue with…" />
        <div className="btns">
          <button className="primary" disabled={busy || !notes.trim()}
            onClick={() => void act(() => api.resumeSpecIssue(graph.name, node.id, notes))}>Resume with notes</button>
          <button disabled={busy} onClick={() => void act(() => api.resolveItem(graph.name, spec.id))}>Acknowledge</button>
          <button disabled={busy} onClick={() => void act(() => api.retryNode(graph.name, node.id))}>Re-run node</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (status === "failed") {
    composer = (
      <>
        {live?.failure && <div className="card fail" style={{ margin: 8 }}><h4>Failed</h4>{rich(live.failure)}</div>}
        <div className="btns">
          <button className="primary" disabled={busy} onClick={() => void act(() => api.retryNode(graph.name, node.id))}>Retry node</button>
        </div>
        <Errors errors={errors} />
      </>
    );
  } else if (status === "running") {
    composer = <div className="msg sys">Running… {stream.busy ? "" : "(idle)"}</div>;
  } else {
    composer = <div className="msg sys">{status === "done" ? (live?.summary ? `Done: ${live.summary}` : "Done.") : status}</div>;
  }

  return (
    <aside>
      <div className="ph">
        <span className="back" onClick={onBack}>← Architect</span>
        <h2>{node.title} {node.checkpoint && <span className="flag" style={{ color: "var(--check)", fontSize: 13 }}>⛳ checkpoint</span>}</h2>
        <div className="meta">
          <b style={{ color: st.color }}>{st.label}</b> · model:{" "}
          <select defaultValue={node.model ?? "graph default"} key={node.id}>
            {MODELS.map((m) => <option key={m}>{m === "graph default" ? `graph default (${graph.defaultModel ?? "—"})` : m}</option>)}
          </select>
        </div>
        {live?.staleReason && <div className="msg sys" style={{ fontSize: 12 }}>Went stale: {live.staleReason}</div>}
        {live?.skipNote && <div className="msg sys" style={{ fontSize: 12 }}>{live.skipNote}</div>}
        <div className="contract">
          <div><h5>Input contract</h5><ul>{node.input.files.length ? node.input.files.map((f) => <li key={f}>{f}</li>) : <li>Goal and requirements (from Architect)</li>}</ul></div>
          <div><h5>Output contract</h5><ul>{[...node.output.files, "summary"].map((f) => <li key={f}>{f}</li>)}</ul>
            <div style={{ marginTop: 4 }}>check: <code>{node.output.check ?? "(none — checkpoint: you read it)"}</code></div></div>
        </div>
        <details><summary>Prompt</summary><div>{node.prompt}</div></details>
      </div>
      {hasSession
        ? (
          <div id="convo">
            {stream.items.length === 0 && <div className="msg sys">{stream.connected ? "Starting the session…" : "reconnecting…"}</div>}
            <ArchLines items={stream.items} />
          </div>
        )
        : <Conversation items={convo} resetKey={"node-" + node.id} />}
      <div className="composer">{composer}</div>
    </aside>
  );
}

// ---- Edge --------------------------------------------------------------
export function EdgePanel({ graph, from, to, status, onOpen, onBack }: {
  graph: Graph; from: GraphNode; to: GraphNode; status: NodeStatus; onOpen: (id: string) => void; onBack: () => void;
}) {
  const edge = graph.edges.find((e) => e.from === from.id && e.to === to.id);
  if (!edge) {
    return (
      <aside>
        <div className="ph"><span className="back" onClick={onBack}>← Architect</span><h2>Contract no longer exists</h2></div>
      </aside>
    );
  }
  return (
    <aside>
      <div className="ph">
        <span className="back" onClick={onBack}>← Architect</span>
        <h2>Contract: <code style={{ fontSize: 15 }}>{edge.label}</code></h2>
        <div className="meta">{from.title} → {to.title} · {status === "done" ? <b style={{ color: "var(--done)" }}>delivered ✓</b> : "not delivered yet"}</div>
      </div>
      <div id="convo">
        <div className="contract" style={{ margin: 0 }}>
          <div><h5>{from.title} outputs</h5><ul>{[...from.output.files, "summary"].map((x) => <li key={x}>{x}</li>)}</ul></div>
          <div><h5>{to.title} expects</h5><ul>{to.input.files.map((x) => <li key={x}>{x}</li>)}</ul></div>
        </div>
        <div className="msg sys">The app checks the two sides match whenever the graph changes, and checks the real output when {from.title} finishes.</div>
      </div>
      <div className="composer"><div className="btns">
        <button className="sm" onClick={() => onOpen(from.id)}>Open {from.title}</button>
        <button className="sm" onClick={() => onOpen(to.id)}>Open {to.title}</button>
      </div></div>
    </aside>
  );
}
