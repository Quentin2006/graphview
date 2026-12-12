import { useEffect, useMemo, useState } from "react";
import { diffGraph } from "../shared/graphdiff.ts";
import { formatPlanningAnswers, missingRequired, type PlanningInterview } from "../shared/planning.ts";
import type { Proposal } from "./api.ts";
import { diffCountsText, nodeDecoration } from "./proposalDiff.ts";
import { EdgeChanges, FieldList } from "./ProposalDiff.tsx";

/** Structured clarifying questions from the Architect: one field per question, choices when offered, free text always. */
export function PlanningInterviewForm({ interview, busy = false, onSubmit }: {
  interview: PlanningInterview;
  busy?: boolean;
  /** Sends the formatted answers as one message; resolves true when the message went out. */
  onSubmit: (text: string) => Promise<boolean>;
}) {
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [tried, setTried] = useState(false);
  const [sendFailed, setSendFailed] = useState(false);
  const missing = useMemo(() => missingRequired(interview, answers), [interview, answers]);
  const empty = interview.questions.every((q) => !(answers[q.id] ?? "").trim());
  const nothingToSend = empty && missing.length === 0;
  const set = (id: string, value: string) => { setAnswers((a) => ({ ...a, [id]: value })); setSendFailed(false); };
  const submit = async () => {
    setTried(true);
    if (missing.length || busy || nothingToSend) return;
    if (!(await onSubmit(formatPlanningAnswers(interview, answers)))) setSendFailed(true);
  };
  return (
    <form className="card arch planning-form" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <div className="chead"><h4>Planning questions</h4></div>
      {interview.questions.map((q) => (
        <fieldset key={q.id} className="planning-q">
          <legend>{q.label}{q.required ? " *" : ""}</legend>
          {q.choices.map((choice) => (
            <label key={choice} className="planning-choice">
              <input type="radio" name={`pq-${q.id}`} value={choice} checked={answers[q.id] === choice}
                disabled={busy} onChange={() => set(q.id, choice)} />
              {choice}
            </label>
          ))}
          <input type="text" className="planning-text" aria-label={q.choices.length ? `${q.label} (your own answer)` : q.label}
            placeholder={q.choices.length ? "Or type your own answer…" : "Type your answer…"}
            value={q.choices.includes(answers[q.id] ?? "") ? "" : (answers[q.id] ?? "")}
            disabled={busy} onChange={(e) => set(q.id, e.target.value)} />
        </fieldset>
      ))}
      {tried && missing.length > 0 && <div className="planning-missing" role="alert">Still needed: {missing.join(", ")}</div>}
      {sendFailed && <div className="planning-missing" role="alert">The answers could not be sent — try again, or answer in the chat box below.</div>}
      <div className="cactions">
        <button type="submit" className="primary sm" disabled={busy || nothingToSend}>Send answers</button>
      </div>
    </form>
  );
}

const stamp = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(); };

/** Two selected history entries compared oldest → newest, reusing the proposal-diff view helpers. */
export function ProposalCompare({ earlier, later }: { earlier: Proposal; later: Proposal }) {
  const diff = useMemo(() => diffGraph(earlier.graph, later.graph), [earlier, later]);
  const changed = diff.nodes.filter((n) => n.status !== "unchanged");
  return (
    <div className="proposal-compare" aria-label="Proposal comparison">
      <div className="cmeta">v{earlier.graph.version} ({stamp(earlier.createdAt)}) → v{later.graph.version} ({stamp(later.createdAt)}): {diffCountsText(diff)}</div>
      {changed.length === 0 && diff.edges.every((e) => e.status === "unchanged") && <div className="pdiff-none">No differences between these two proposals.</div>}
      {changed.map((nd) => {
        const deco = nodeDecoration(nd);
        const title = nd.after?.title ?? nd.before?.title ?? nd.id;
        const node = nd.after ?? nd.before;
        const changes = nd.status === "changed" ? nd.changes
          : Object.entries(node ?? {}).filter(([k]) => k !== "id" && k !== "title")
            .map(([field, v]) => nd.status === "added" ? { field, before: undefined, after: v } : { field, before: v, after: undefined });
        return (
          <section key={nd.id} className="proposal-compare-node">
            <h5>{title} <span className={"pdiff-status " + deco.status}>{deco.tag}</span></h5>
            <FieldList changes={changes} status={nd.status} />
          </section>
        );
      })}
      <EdgeChanges edges={diff.edges} />
    </div>
  );
}

/** The Architect's past proposals for this graph (newest first); tick two to compare them. */
export function ProposalHistory({ history, loading, error }: { history: Proposal[]; loading: boolean; error: string }) {
  const [picked, setPicked] = useState<number[]>([]);
  // Defensive: the server filters these, but a malformed entry must never take down the panel.
  const entries = history.filter((p) => Array.isArray(p.graph?.nodes) && Array.isArray(p.graph?.edges));
  useEffect(() => { setPicked([]); }, [history]);
  const toggle = (i: number) => setPicked((cur) => (cur.includes(i) ? cur.filter((x) => x !== i) : [...cur, i].slice(-2)));
  // History is newest first: a higher index is older, so compare oldest → newest whichever was ticked first.
  const pair = picked.length === 2 ? [entries[Math.max(...picked)]!, entries[Math.min(...picked)]!] : null;
  return (
    <div className="card arch proposal-history">
      <div className="chead"><h4>Proposal history</h4></div>
      {loading && <div className="cbody">Loading proposals…</div>}
      {error && <div className="cbody" role="alert">{error}</div>}
      {!loading && !error && entries.length === 0 && <div className="cbody">No past proposals yet — they appear here after the Architect proposes a graph.</div>}
      {entries.map((p, i) => (
        <label key={`${p.createdAt}:${i}`} className="proposal-history-row">
          <input type="checkbox" checked={picked.includes(i)} disabled={picked.length >= 2 && !picked.includes(i)}
            aria-label={`Compare proposal v${p.graph.version} from ${stamp(p.createdAt)}`}
            onChange={() => toggle(i)} />
          <span>v{p.graph.version} · {stamp(p.createdAt)} · {p.graph.nodes.length} nodes</span>
        </label>
      ))}
      {picked.length === 1 && <div className="cbody">Tick one more proposal to compare.</div>}
      {pair && <ProposalCompare earlier={pair[0]!} later={pair[1]!} />}
    </div>
  );
}
