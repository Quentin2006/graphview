import { useState, type ReactNode } from "react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { ConvItem, NodeStatus, RunState } from "../shared/runstate.ts";
import { ApiError } from "./api.ts";
import { Conversation } from "./Conversation.tsx";
import { ST } from "./status.ts";

export type Save = (g: Graph) => Promise<void>;

const MODELS = ["graph default", "opus-5.5", "sonnet-5.5", "haiku-5.5", "gpt-6.2", "deepseek-v4.1"];

function Errors({ errors }: { errors: string[] }) {
  return errors.length ? <ul className="errors">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null;
}

const lines = (s: string) => s.split("\n").map((x) => x.trim()).filter(Boolean);

// ---- Architect ---------------------------------------------------------
export function ArchitectPanel({ graph, runstate }: { graph: Graph; runstate: RunState | null }) {
  return (
    <aside>
      <div className="ph">
        <h2>◈ Architect</h2>
        <div className="meta">
          Designs and edits the graph · v{graph.version} · {graph.nodes.length} nodes · one branch, no overlapping files ✓ ·{" "}
          <a style={{ color: "var(--arch)" }} href="#history">history (git)</a>
        </div>
      </div>
      <Conversation items={runstate?.architect ?? []} resetKey={"arch-" + graph.name} />
      <div className="composer">
        <textarea placeholder="Talk to the Architect: ask why, request changes, re-plan…" />
        <div className="btns"><button className="primary">Send</button></div>
      </div>
    </aside>
  );
}

// ---- Node --------------------------------------------------------------
type Mode = "view" | "prompt" | "contracts";

export function NodePanel({ graph, node, status, convo, onSave, onBack }: {
  graph: Graph; node: GraphNode; status: NodeStatus; convo: ConvItem[]; onSave: Save; onBack: () => void;
}) {
  const [mode, setMode] = useState<Mode>("view");
  const [errors, setErrors] = useState<string[]>([]);
  const [prompt, setPrompt] = useState(node.prompt);
  const [inp, setInp] = useState(node.input.files.join("\n"));
  const [outp, setOutp] = useState(node.output.files.join("\n"));
  const [check, setCheck] = useState(node.output.check ?? "");
  const st = ST[status];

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
  } else if (status === "checkpoint") {
    composer = (<><textarea placeholder="Notes if sending back…" /><div className="btns"><button className="primary">Approve &amp; hand off</button><button>Send back with notes</button></div></>);
  } else if (status === "needs-you") {
    composer = (<><textarea placeholder="Add context…" /><div className="btns"><button className="primary">Send</button></div></>);
  } else if (status === "failed") {
    composer = (<div className="btns"><button className="primary">Retry node</button><button>Ask Architect to fix</button><button>Edit contract</button></div>);
  } else if (status === "running") {
    composer = (<><textarea placeholder="Message this session…" /><div className="btns"><button className="primary">Send</button><button>Pause</button><button>⚑ Flag to Architect</button></div></>);
  } else {
    composer = (<><textarea placeholder="Message this session…" /><div className="btns"><button className="primary">Send</button></div></>);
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
        <div className="contract">
          <div><h5>Input contract</h5><ul>{node.input.files.length ? node.input.files.map((f) => <li key={f}>{f}</li>) : <li>Goal and requirements (from Architect)</li>}</ul></div>
          <div><h5>Output contract</h5><ul>{[...node.output.files, "summary"].map((f) => <li key={f}>{f}</li>)}</ul>
            <div style={{ marginTop: 4 }}>check: <code>{node.output.check ?? "(none — checkpoint: you read it)"}</code></div></div>
        </div>
        <details><summary>Prompt</summary><div>{node.prompt}</div></details>
      </div>
      <Conversation items={convo} resetKey={"node-" + node.id} />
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
