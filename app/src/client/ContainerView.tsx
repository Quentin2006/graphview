import { useCallback, useEffect, useRef, useState } from "react";
import "./container.css";
import type { GraphNode } from "../shared/types.ts";
import type { LiveNode } from "../shared/runstate.ts";
import type { LaneInspection } from "./container.ts";
import {
  browserHostPort, browserUrl, containerShortName, effectiveIsolation, isolationLabel, lastRound,
  listenAddress, mountLabel, portProcess, prHref, prId, PR_STATE_LABEL, processCell, processColumns,
  PUBLISHED_PORTS_HELP, reviewRoundLabel, shortImage, unreachableHint,
} from "./container.ts";
import { inspectContainer, projectIdOf } from "./containerApi.ts";
import { ApiError } from "./api.ts";

const errText = (e: unknown): string => e instanceof ApiError ? e.errors.join("; ") : String(e);

/** Poll cadence for a visible container panel (spec: ~2 s; stopped when hidden). */
export const CONTAINER_POLL_MS = 2000;

/** Container, mounts, isolation and PR details for a node in the right-hand panel. */
export function ContainerView({ client, graph, node, live, visible }: {
  client: Pick<import("./api.ts").ProjectApi, "uploadUrl">;
  graph: string; node: GraphNode; live: LiveNode | null; visible: boolean;
}) {
  const lane = live?.lane;
  const isolation = effectiveIsolation(node);
  const pr = live?.pr;
  const [inspection, setInspection] = useState<LaneInspection | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  /** Selected *container* port. Host ports always come from the latest inspection. */
  const [browserPort, setBrowserPort] = useState<number | null>(null);
  const [browserPath, setBrowserPath] = useState("/");
  const [browserKey, setBrowserKey] = useState(0);
  const [notice, setNotice] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const inFlight = useRef<AbortController | null>(null);
  const previousHostPort = useRef<number | null>(null);
  const selectedPort = useRef<number | null>(null);

  const projectId = projectIdOf(client);
  const refresh = useCallback(async () => {
    if (!lane) return;
    inFlight.current?.abort();
    const ctl = new AbortController();
    inFlight.current = ctl;
    setLoading(true);
    try {
      const next = await inspectContainer(projectId, graph, lane, ctl.signal);
      if (ctl.signal.aborted) return;
      setInspection(next);
      setError("");
      // Re-point the iframe when the current mapping moves. Host ports are never remembered.
      if (selectedPort.current !== null) {
        const fresh = browserHostPort(next, selectedPort.current);
        if (previousHostPort.current !== null && fresh !== previousHostPort.current) {
          setNotice(`Port changed to ${fresh ?? "unavailable"}: the browser was re-pointed.`);
        }
        previousHostPort.current = fresh;
      }
    } catch (e) {
      if (!ctl.signal.aborted) setError(errText(e));
    } finally {
      if (!ctl.signal.aborted) setLoading(false);
    }
  }, [projectId, graph, lane]);

  useEffect(() => {
    setInspection(null);
    setError("");
    setBrowserPort(null);
    selectedPort.current = null;
    previousHostPort.current = null;
    setBrowserPath("/");
    setNotice("");
    setExpanded(false);
    setFullscreen(false);
  }, [lane, node.id]);

  useEffect(() => {
    if (!visible || !lane) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), CONTAINER_POLL_MS);
    return () => { window.clearInterval(timer); inFlight.current?.abort(); };
  }, [visible, lane, refresh]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 6000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  // The browser is only meaningful for container nodes with a live lane.
  const openPort = (port: number) => {
    previousHostPort.current = browserHostPort(inspection, port);
    selectedPort.current = port;
    setBrowserPort(port);
    setBrowserPath("/");
    setBrowserKey((k) => k + 1);
    setNotice("");
  };
  const latestPort = browserPort !== null ? browserHostPort(inspection) : null;
  const url = latestPort !== null ? browserUrl(latestPort) + browserPath.replace(/^\/+/, "") : "";
  selectedPort.current = browserPort;
  const columns = processColumns(inspection?.processes ?? []);
  const listeners = inspection?.listening ?? [];
  const mounts = node.mounts ?? [];

  return <div className="ct">
    <div className="ct-head">
      <span className={"ct-badge " + (isolation === "host" ? "host" : "container")}>{isolationLabel(isolation)}</span>
      <span className="ct-title">Container</span>
      {lane && <span className="ct-lane mono" title={`Lane ${lane}`}>{lane}</span>}
      <button className="ct-mini" title="Refresh container" aria-label="Refresh container" disabled={!lane || loading} onClick={() => void refresh()}>↻</button>
    </div>

    {isolation === "host" ? (
      <div className="ct-empty">This node runs on the host (no lane container).</div>
    ) : !lane ? (
      <div className="ct-empty">No lane container yet; it starts when the node runs.</div>
    ) : (
      <>
        <dl className="ct-facts">
          <dt>Name</dt><dd className="mono" title={inspection?.name ?? lane}>{inspection?.name ?? lane}</dd>
          <dt>Image</dt><dd className="mono" title={inspection?.image}>{inspection ? shortImage(inspection.image) : "…"}</dd>
          <dt>State</dt><dd><span className={"ct-state " + (inspection?.status ?? "unknown")}>{inspection?.status ?? "loading"}</span></dd>
          <dt>Node</dt><dd className="mono">{inspection?.node ?? (live?.lane ? node.id : "—")}</dd>
        </dl>
        {error && <div className="ct-error" role="alert">{error}</div>}

        <div className="ct-sub">
          <div className="ct-subhead">Listening ports <span className="ct-count">{listeners.length}</span></div>
          {listeners.length === 0 && <div className="ct-empty">No listening TCP ports yet.</div>}
          <ul className="ct-ports">
            {listeners.map((p) => <li key={p.port + p.address}>
              <span className="ct-port mono">{p.port}</span>
              <span className="ct-proc mono" title={`${listenAddress(p)} · ${portProcess(p)}`}>{portProcess(p)}</span>
              {p.reachable
                ? <button className="ct-open" onClick={() => openPort(p.port)}>Open</button>
                : <span className="ct-no" title={unreachableHint(p)}>not reachable</span>}
            </li>)}
          </ul>
          <div className="ct-hint">Serve on one of the published ports ({PUBLISHED_PORTS_HELP}) to make a port reachable.</div>
        </div>

        <details className="ct-sub ct-fold" open={expanded} onToggle={(e) => setExpanded(e.currentTarget.open)}>
          <summary className="ct-subhead">Processes <span className="ct-count">{(inspection?.processes ?? []).length}</span></summary>
          {(inspection?.processes ?? []).length === 0 ? <div className="ct-empty">No processes reported.</div>
            : <div className="ct-table-wrap"><table className="ct-table">
              <thead><tr>{columns.map((c) => <th key={c.key}>{c.label}</th>)}</tr></thead>
              <tbody>{(inspection?.processes ?? []).map((row, i) => <tr key={i}>
                {columns.map((c) => <td key={c.key} className="mono" title={processCell(row, c.key)}>{processCell(row, c.key)}</td>)}
              </tr>)}</tbody>
            </table></div>}
        </details>

        {browserPort !== null && latestPort !== null && (
          <div className={"ct-browser" + (fullscreen ? " expanded" : "")}>
            <div className="ct-browserbar">
              <button className="ct-mini" title="Back to ports" aria-label="Back to ports" onClick={() => { setBrowserPort(null); setNotice(""); setFullscreen(false); }}>← Ports</button>
              <input className="ct-address mono" aria-label="Browser address path" value={browserPath}
                onChange={(e) => setBrowserPath(e.target.value)} placeholder="/" spellCheck={false}
                onKeyDown={(e) => { if (e.key === "Enter") setBrowserKey((k) => k + 1); }} />
              <button className="ct-mini" title="Reload" aria-label="Reload" onClick={() => setBrowserKey((k) => k + 1)}>↻</button>
              <button className="ct-mini" title="Open in new tab" aria-label="Open in new tab" onClick={() => window.open(url, "_blank", "noopener,noreferrer")}>↗</button>
              <button className="ct-mini" title={fullscreen ? "Shrink browser" : "Expand browser"} aria-label={fullscreen ? "Shrink browser" : "Expand browser"} onClick={() => setFullscreen((v) => !v)}>{fullscreen ? "⤡" : "⤢"}</button>
            </div>
            {notice && <div className="ct-notice" role="status">{notice}</div>}
            <iframe key={`${latestPort}-${browserKey}`} className="ct-iframe" src={url} title={`Browser for ${containerShortName(inspection?.name ?? lane)}`} sandbox="allow-forms allow-scripts allow-same-origin allow-popups" />
          </div>
        )}
      </>
    )}

    <div className="ct-sub">
      <div className="ct-subhead">Mounts <span className="ct-count">{mounts.length}</span></div>
      {mounts.length === 0 && <div className="ct-empty">No extra host mounts.</div>}
      <ul className="ct-mounts">
        {mounts.map((m, i) => <li key={i}>
          <span className="mono ct-mount-path" title={m.path}>{m.path}</span>
          <span className={"ct-mode " + m.mode}>{m.mode}</span>
          <span className="ct-why">{m.why}</span>
        </li>)}
      </ul>
    </div>

    <div className="ct-sub">
      <div className="ct-subhead">Pull request
        {pr && <span className={"ct-prstate " + pr.state}>{PR_STATE_LABEL[pr.state]}</span>}
      </div>
      {!pr ? <div className="ct-empty">No pull request yet; it is created after the first submission.</div> : <>
        <dl className="ct-facts">
          <dt>ID</dt><dd className="mono">{prId(pr)}</dd>
          <dt>Base</dt><dd className="mono" title={pr.base}>{pr.base}</dd>
          <dt>Head</dt><dd className="mono" title={pr.head}>{pr.head}</dd>
          <dt>State</dt><dd>{PR_STATE_LABEL[pr.state]}{pr.mergedAt ? ` · ${pr.mergedAt}` : ""}</dd>
        </dl>
        {prHref(pr) && <a className="ct-gh" href={prHref(pr)!} target="_blank" rel="noopener noreferrer">Open on GitHub ↗</a>}
        <div className="ct-subhead">Review rounds <span className="ct-count">{pr.rounds.length}</span></div>
        {pr.rounds.length === 0 && <div className="ct-empty">No reviews yet.</div>}
        <ul className="ct-rounds">
          {pr.rounds.map((r, i) => <li key={i}>
            <div className={"ct-verdict " + r.verdict}>{reviewRoundLabel(r)}</div>
            {r.comments && <div className="ct-comments">{r.comments}</div>}
          </li>)}
        </ul>
        {live?.reviewRequested && <div className="ct-notice">Reviewer requested changes; the node is reworking them.</div>}
        {lastRound(pr)?.verdict === "approve" && pr.state === "merged" && pr.mergeCommit && (
          <div className="ct-hint mono">merge {pr.mergeCommit.slice(0, 12)}</div>
        )}
      </>}
    </div>
  </div>;
}

/** Small PR state indicator used in the node panel header. */
export function PrChip({ live }: { live: LiveNode | null }) {
  const pr = live?.pr;
  if (!pr) return null;
  return <span className={"ct-prstate panel-pr " + pr.state} title={`PR ${prId(pr)} · ${PR_STATE_LABEL[pr.state]}`}>
    PR {PR_STATE_LABEL[pr.state]}
  </span>;
}
