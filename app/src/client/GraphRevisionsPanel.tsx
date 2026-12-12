// B13: revision history panel — list, view/diff against current, restore (which appends a new revision).
import { useEffect, useState } from "react";
import type { Graph } from "../shared/types.ts";
import type { GraphRevision, GraphRevisionMeta, GraphRevisionPin } from "../shared/graph-revisions.ts";
import { diffGraph, diffSummaryLines } from "../shared/graphdiff.ts";
import type { ProjectApi } from "./api.ts";
import { humanError } from "./api.ts";

export const pinChanged = (pin: GraphRevisionPin | undefined, currentHash: string | undefined): boolean =>
  Boolean(pin && currentHash && pin.hash !== currentHash);

/** Human diff lines from one graph to another, via the shared structured diff. */
export const revisionDiffLines = (before: Graph, after: Graph): string[] => diffSummaryLines(diffGraph(before, after));

type RevisionsClient = Pick<ProjectApi, "revisions" | "revision" | "restoreRevision">;

export function GraphRevisionsPanel({ client, graph, graphPin, readOnly = false, onRestored }: {
  client: RevisionsClient;
  graph: Graph;
  graphPin?: GraphRevisionPin;
  readOnly?: boolean;
  onRestored?: () => void;
}) {
  const [revisions, setRevisions] = useState<GraphRevisionMeta[] | null>(null);
  const [currentHash, setCurrentHash] = useState<string | undefined>(undefined);
  const [open, setOpen] = useState<GraphRevision | null>(null);
  const [pinDiff, setPinDiff] = useState<string[] | null>(null);
  const [armed, setArmed] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");

  const load = () => {
    client.revisions(graph.name)
      .then((r) => { setRevisions(r.revisions); setCurrentHash(r.currentHash); })
      .catch((e) => setError(humanError(e)));
  };
  useEffect(load, [client, graph.name, graph.version]); // eslint-disable-line react-hooks/exhaustive-deps

  const changed = pinChanged(graphPin, currentHash);
  useEffect(() => {
    if (!changed || !graphPin) { setPinDiff(null); return; }
    client.revision(graph.name, graphPin.revisionId)
      .then((r) => setPinDiff(revisionDiffLines(r.revision.graph, graph)))
      .catch(() => setPinDiff(null)); // pinned revision trimmed from history: banner only, no diff lines
  }, [client, graph, graphPin, changed]); // eslint-disable-line react-hooks/exhaustive-deps

  const view = async (id: string) => {
    setError("");
    try { setOpen((await client.revision(graph.name, id)).revision); }
    catch (e) { setError(humanError(e)); }
  };

  const restore = async (id: string) => {
    if (armed !== id) { setArmed(id); return; }
    setArmed(null); setBusy(true); setError(""); setNotice("");
    try {
      const r = await client.restoreRevision(graph.name, id);
      setNotice(`Restored as v${r.graph.version} (revision ${r.revision.hash.slice(0, 8)}).`);
      setOpen(null); load(); onRestored?.();
    } catch (e) { setError(humanError(e)); }
    finally { setBusy(false); }
  };

  return (
    <section className="graph-revisions" aria-label="Graph revision history">
      <h4>Graph revisions</h4>
      {changed && graphPin && (
        <div className="rev-pin-changed" role="status">
          Graph changed since this run started (pinned v{graphPin.version}).
          {pinDiff && <ul>{pinDiff.map((l, i) => <li key={i}>{l}</li>)}</ul>}
        </div>
      )}
      {error && <div className="rev-error">{error}</div>}
      {notice && <div className="rev-notice">{notice}</div>}
      {revisions === null && !error && <div className="rev-empty">Loading revisions…</div>}
      {revisions?.length === 0 && <div className="rev-empty">No revisions yet.</div>}
      <ul className="rev-list">
        {revisions?.map((r) => (
          <li key={r.id + r.at}>
            <span className="rev-meta">v{r.version} · {r.source} · {new Date(r.at).toLocaleString()} · {r.hash.slice(0, 8)}{r.restoredFrom ? " (restore)" : ""}</span>
            <span className="rev-actions">
              <button type="button" className="sm" onClick={() => void view(r.id)}>View / diff</button>
              {!readOnly && <button type="button" className="sm" disabled={busy} onClick={() => void restore(r.id)}>
                {armed === r.id ? "Click again to restore" : "Restore"}
              </button>}
            </span>
          </li>
        ))}
      </ul>
      {open && (
        <div className="rev-detail">
          <div className="rev-meta">v{open.version} · {open.source} · {open.hash.slice(0, 12)}</div>
          <div>Nodes: {open.graph.nodes.map((n) => n.id).join(", ") || "(none)"}</div>
          <ul>{revisionDiffLines(open.graph, graph).map((l, i) => <li key={i}>{l}</li>)}</ul>
          {!readOnly && (
            <button type="button" className="sm" disabled={busy} onClick={() => void restore(open.id)}>
              {armed === open.id ? "Click again to restore this revision" : "Restore this revision"}
            </button>
          )}
        </div>
      )}
    </section>
  );
}
