import { useMemo, useState } from "react";
import "./proposal-diff.css";
import type { Graph } from "../shared/types.ts";
import { diffGraphAccess, lineDiff, type EdgeDiff, type FieldChange, type GraphDiff, type NodeDiff } from "../shared/graphdiff.ts";
import { kindLabel } from "./kinds.ts";
import { accessFlags, collapseUnchanged, compactValue, expandFieldChanges, fieldLabel, isPromptField, listItems, type AccessFlag, type CollapsedLine } from "./proposalDiff.ts";

const Back = () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3 5 8l5 5" /></svg>;

function value(v: unknown): string {
  if (v === undefined) return "—";
  if (typeof v === "string") return v || "(empty)";
  return compactValue(v) || "(none)";
}

/** Expandable line diff: unchanged runs collapsed to a clickable "… N unchanged lines" row. */
function LineChange({ change, added, removed }: { change: FieldChange; added: boolean; removed: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const lines = useMemo(() => lineDiff(added ? "" : String(change.before ?? ""), removed ? "" : String(change.after ?? "")), [change, added, removed]);
  const shown = useMemo(() => collapseUnchanged(lines, 2), [lines]);
  return (
    <section className="pdiff-field prompt">
      <h4>{fieldLabel(change.field)}</h4>
      <pre className="pdiff-lines"><code>{shown.map((l: CollapsedLine, i) => l.op === "fold"
        ? <button type="button" key={i} className="pdiff-fold" onClick={() => setExpanded(true)}>{l.text} (show)</button>
        : <span key={i} className={"dl-" + l.op}>{l.op === "add" ? "+ " : l.op === "del" ? "− " : "  "}{l.text}{"\n"}</span>)}</code></pre>
      {expanded && <pre className="pdiff-lines full"><code>{lines.map((l, i) =>
        <span key={i} className={"dl-" + l.op}>{l.op === "add" ? "+ " : l.op === "del" ? "− " : "  "}{l.text}{"\n"}</span>)}</code></pre>}
      {expanded && <button type="button" className="pdiff-fold" onClick={() => setExpanded(false)}>Collapse unchanged lines</button>}
    </section>
  );
}

/** Compact before → after for non-prompt fields, with added/removed list items highlighted. */
function ValueChange({ change, status }: { change: FieldChange; status: NodeDiff["status"] }) {
  const before = status === "added" ? [] : listItems(change.before);
  const after = status === "removed" ? [] : listItems(change.after);
  const isList = Array.isArray(change.before) || Array.isArray(change.after) ||
    (change.field === "input" || change.field === "output" || change.field === "skills");
  const addedItems = isList ? after.filter((x) => !before.includes(x)) : [];
  const removedItems = isList ? before.filter((x) => !after.includes(x)) : [];
  return (
    <section className="pdiff-field">
      <h4>{fieldLabel(change.field)}</h4>
      {isList ? (
        <div className="pdiff-lists">
          {removedItems.map((x, i) => <div key={"r" + i} className="pdiff-item removed">− {x}</div>)}
          {addedItems.map((x, i) => <div key={"a" + i} className="pdiff-item added">+ {x}</div>)}
          {!addedItems.length && !removedItems.length && <div className="pdiff-item">{before.length ? value(change.before) : "(none)"}</div>}
        </div>
      ) : status === "added" || status === "removed" ? (
        // Added/removed node: plain "+ value" / "− value" line, no before/after scaffolding.
        <div className={`pdiff-item ${status}`}>{status === "added" ? "+ " : "− "}{value(status === "added" ? change.after : change.before)}</div>
      ) : (
        <div className="pdiff-values">
          <div className="pdiff-value before"><span>before</span><code>{value(change.before)}</code></div>
          <div className="pdiff-value after"><span>after</span><code>{value(change.after)}</code></div>
        </div>
      )}
    </section>
  );
}

export function FieldList({ changes, status }: { changes: FieldChange[]; status: NodeDiff["status"] }) {
  return <>{expandFieldChanges(changes).map((c, i) => isPromptField(c)
    ? <LineChange key={c.field + i} change={c} added={status === "added"} removed={status === "removed"} />
    : <ValueChange key={c.field + i} change={c} status={status} />)}</>;
}

/** Prominent approval highlights: host isolation, rw mounts, and other access changes. */
export function AccessList({ flags }: { flags: AccessFlag[] }) {
  if (!flags.length) return null;
  const warnings = flags.filter((f) => f.severity === "warning").length;
  return (
    <section className="pdiff-access" aria-label="Isolation and host access changes">
      <h3>Containers &amp; host access {warnings > 0 && <span className="pdiff-access-count">{warnings} warning{warnings === 1 ? "" : "s"}</span>}</h3>
      <div className="pdiff-access-list">
        {flags.map((f) => (
          <div key={f.id} className={`pdiff-access-item ${f.kind} ${f.severity}`}>
            <span className="pdiff-access-badge">{f.severity === "warning" ? "!" : f.kind === "mount" ? "M" : "C"}</span>
            <div className="pdiff-access-body">
              <code>{f.text}</code>
              <div className="pdiff-access-detail">{f.detail}</div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

export function EdgeChanges({ edges }: { edges: EdgeDiff[] }) {
  const changed = edges.filter((e) => e.status !== "unchanged");
  if (!changed.length) return <div className="pdiff-none">No edge changes.</div>;
  return <ul className="pdiff-edges">{changed.map((e) => (
    <li key={e.key} className={e.status}>
      <span className="pdiff-estatus">{e.status === "added" ? "+" : e.status === "removed" ? "−" : "~"}</span>
      <code>{e.key}</code>
      {e.status !== "added" && <span className="pdiff-edge-label">before: {e.before?.label ?? "—"}{e.before?.fork ? " (fork)" : ""}{e.before?.on === "failure" ? " (on failure)" : ""}{e.before?.route ? ` (route: ${e.before.route})` : ""}</span>}
      {e.status !== "removed" && <span className="pdiff-edge-label">after: {e.after?.label ?? "—"}{e.after?.fork ? " (fork)" : ""}{e.after?.on === "failure" ? " (on failure)" : ""}{e.after?.route ? ` (route: ${e.after.route})` : ""}</span>}
    </li>
  ))}</ul>;
}

/** Right-hand panel for the selected node in diff mode. */
export function ProposalDiff({ current, proposalGraph, diff, nodeId, onBack }: {
  current: Graph; proposalGraph: Graph; diff: GraphDiff; nodeId: string; onBack: () => void;
}) {
  const nd = diff.nodes.find((n) => n.id === nodeId);
  const node = proposalGraph.nodes.find((n) => n.id === nodeId) ?? current.nodes.find((n) => n.id === nodeId);
  // Added/removed nodes: plain field list. Title is already in the panel header, so don't re-list it.
  const allChanges: FieldChange[] = nd?.status === "added"
    ? Object.entries(node ?? {}).filter(([k]) => k !== "id" && k !== "title").map(([field, after]) => ({ field, before: undefined, after }))
    : nd?.status === "removed"
      ? Object.entries(node ?? {}).filter(([k]) => k !== "id" && k !== "title").map(([field, before]) => ({ field, before, after: undefined }))
      : nd?.changes ?? [];
  const nodeEdges = diff.edges.filter((e) => e.before?.from === nodeId || e.before?.to === nodeId || e.after?.from === nodeId || e.after?.to === nodeId);
  const hasEdgeChanges = nodeEdges.some((e) => e.status !== "unchanged");
  const status = nd?.status ?? "unchanged";
  const accessChange = diff.nodes
    .filter((n) => n.id === nodeId && n.status !== "unchanged")
    .flatMap((n) => diffGraphAccess({ ...diff, nodes: [n] }));
  const flags = accessChange.flatMap((c) => accessFlags({ ...c, afterIsolation: node?.isolation }));
  return (
    <aside className="panel proposal-diff">
      <div className="ph">
        <div className="phrow"><h2>Proposed changes</h2><button type="button" className="sm" onClick={onBack}><Back /> Back to Architect</button></div>
        <div className="meta">{node?.title ?? nodeId} · {status}</div>
      </div>
      <div className="pdiff-scroll">
        <div className="pdiff-col">
          <div className={"pdiff-status " + status}>
            {status === "added" ? "+ new node" : status === "removed" ? "− removed node" : status === "changed" ? "~ changed node" : "unchanged node"}
          </div>
          {node && <div className="pdiff-kind">{kindLabel(node)}</div>}
          <AccessList flags={flags} />
          {allChanges.length === 0 && <div className="pdiff-none">No field changes for this node.</div>}
          <FieldList changes={allChanges} status={status} />
          {(diff.graph.length > 0 || hasEdgeChanges) && (
            <section className="pdiff-graph">
              <h3>Graph</h3>
              {diff.graph.length > 0 && <FieldList changes={diff.graph} status="changed" />}
              {hasEdgeChanges && <>
                <h4>Edge changes</h4>
                <EdgeChanges edges={nodeEdges} />
              </>}
            </section>
          )}
        </div>
      </div>
    </aside>
  );
}
