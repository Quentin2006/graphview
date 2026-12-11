import { useCallback, useEffect, useRef, useState } from "react";
import "./container.css";
import type { GraphNode } from "../shared/types.ts";
import type { GraphPrInfo, LiveNode } from "../shared/runstate.ts";
import type { LaneInspection } from "./container.ts";
import {
  browserHostPort, browserUrl, containerShortName, containerTabState, effectiveIsolation, hostPortForContainerPort,
  isolationLabel, listenAddress, mountLabel, portProcess, prHref, prId, PR_STATE_LABEL, processCell, processColumns,
  shortImage, unreachableHint,
} from "./container.ts";
import { inspectContainer, inspectContainers, projectIdOf } from "./containerApi.ts";
import { ApiError, humanError } from "./api.ts";

/** Poll cadence for a visible container panel (spec: ~2 s; stopped when hidden). */
export const CONTAINER_POLL_MS = 2000;
/** Slower confirmation cadence after a first 404; polling stops after the second consecutive 404. */
export const CONTAINER_MISSING_POLL_MS = 10000;

/** Container, mounts, isolation and PR details for a node in the right-hand panel. */
export function ContainerView({ client, graph, node, live, visible, graphPr: pr, bare = false }: {
  client: Pick<import("./api.ts").ProjectApi, "uploadUrl">;
  graph: string; node: GraphNode; live: LiveNode | null; visible: boolean; graphPr?: GraphPrInfo;
  /** In the Container tab the tab already says "Container": drop the duplicated title. */
  bare?: boolean;
}) {
  const lane = live?.lane;
  // The live record is authoritative for a run node; the node config covers never-run nodes.
  const isolation = live?.isolation ?? effectiveIsolation(node);
  const [inspection, setInspection] = useState<LaneInspection | null>(null);
  const [error, setError] = useState("");
  const [settled, setSettled] = useState(false);
  const [missingCount, setMissingCount] = useState(0);
  const [lastName, setLastName] = useState("");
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
  const tabState = containerTabState({ isolation, lane, inspection, settled, missing: missingCount > 0, error });
  const refresh = useCallback(async () => {
    // One fetch at a time: a poll tick during a slow fetch is skipped, not an abort-restart.
    if (inFlight.current && !inFlight.current.signal.aborted) return;
    const ctl = new AbortController();
    inFlight.current = ctl;
    setLoading(true);
    const markMissing = () => {
      setInspection(null);
      setSettled(true);
      setError("");
      setMissingCount((c) => c + 1);
    };
    try {
      if (!lane) {
        // No lane to inspect yet: one list fetch to check the server, then settle back to "none".
        // The lane itself arrives via the live record when the node runs.
        if (isolation !== "host") await inspectContainers(projectId, graph, ctl.signal).catch(() => undefined);
        return;
      }
      if (isolation === "host") return;
      const next = await inspectContainer(projectId, graph, lane, ctl.signal);
      if (ctl.signal.aborted) return;
      if (!next?.name) { markMissing(); return; } // empty 200 is the same reality as a 404
      setInspection(next);
      setLastName(next.name);
      setSettled(true);
      setError("");
      setMissingCount(0);
      // Re-point the iframe when the current mapping moves. Host ports are never remembered.
      if (selectedPort.current !== null) {
        const fresh = browserHostPort(next, selectedPort.current);
        if (previousHostPort.current !== null && fresh !== previousHostPort.current) {
          setNotice(`Port changed to ${fresh ?? "unavailable"}: the browser was re-pointed.`);
        }
        previousHostPort.current = fresh;
      }
    } catch (e) {
      if (ctl.signal.aborted) return;
      if (e instanceof ApiError && e.status === 404) {
        // Expected when a lane exists but its container is gone: data, not an error to display raw.
        markMissing();
      } else {
        setSettled(true);
        setError(humanError(e));
        setMissingCount(0);
      }
    } finally {
      if (!ctl.signal.aborted) setLoading(false);
      if (inFlight.current === ctl) inFlight.current = null;
    }
  }, [projectId, graph, lane, isolation]);
  /** Manual refresh: from terminal "missing" the count resets so polling re-enables. */
  const manualRefresh = useCallback(() => {
    if (tabState === "missing") setMissingCount(0);
    void refresh();
  }, [tabState, refresh]);

  useEffect(() => {
    setInspection(null);
    setError("");
    setSettled(false);
    setMissingCount(0);
    setLastName("");
    setLoading(false);
    setBrowserPort(null);
    selectedPort.current = null;
    previousHostPort.current = null;
    setBrowserPath("/");
    setNotice("");
    setExpanded(false);
    setFullscreen(false);
  }, [lane, node.id]);

  const pollStopped = missingCount >= 2;
  const pollMs = missingCount > 0 ? CONTAINER_MISSING_POLL_MS : CONTAINER_POLL_MS;

  // First fetch for this lane (and on re-show); host nodes never poll the container endpoint.
  useEffect(() => {
    if (!visible || !lane || isolation === "host") return;
    void refresh();
    return () => { inFlight.current?.abort(); };
  }, [visible, lane, isolation, refresh]);

  // Cadence ticks only (no immediate fetch): 2 s normally, 10 s after a first 404, stopped after the second.
  useEffect(() => {
    if (!visible || !lane || isolation === "host" || pollStopped) return;
    const timer = window.setInterval(() => void refresh(), pollMs);
    return () => window.clearInterval(timer);
  }, [visible, lane, isolation, pollStopped, pollMs, refresh]);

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
  const latestPort = browserPort !== null ? browserHostPort(inspection, browserPort) : null;
  const url = latestPort !== null ? browserUrl(latestPort) + browserPath.replace(/^\/+/, "") : "";
  selectedPort.current = browserPort;
  const columns = processColumns(inspection?.processes ?? []);
  const listeners = inspection?.listening ?? [];
  const mounts = node.mounts ?? [];

  return <div className="ct">
    <div className="ct-head">
      <span className={"ct-badge " + (isolation === "host" ? "host" : "container")}>{isolationLabel(isolation)}</span>
      {!bare && isolation !== "host" && <span className="ct-title">Container</span>}
      {lane && <span className="ct-lane mono" title={`Lane ${lane}`}>{lane}</span>}
      {isolation !== "host" && (
        <button className="ct-mini" aria-label="Refresh container" disabled={loading}
          title={tabState === "none" ? "Container starts when the node runs" : "Refresh container"}
          onClick={manualRefresh}>
          {loading ? <span className="spin sm" aria-hidden="true" /> : "↻"}
        </button>)}
    </div>

    {tabState === "host" ? (
      <>
        <div className="ct-title">Runs on this computer</div>
        <div className="ct-empty">This node runs on the host (no lane container).</div>
      </>
    ) : tabState === "none" ? (
      <div className="ct-empty">No lane container yet; it starts when the node runs.</div>
    ) : tabState === "missing" ? (
      <div className="ct-empty" role="status">
        No container right now — it starts when the node runs.
        <span> Last known container: <span className="mono">{lastName || lane}</span></span>
      </div>
    ) : tabState === "error" ? (
      <div className="ct-error" role="alert">
        Couldn't check the container{error ? `: ${error}` : "."}{" "}
        <button className="ct-open" onClick={manualRefresh} disabled={loading}>Retry</button>
      </div>
    ) : (
      <>
        <dl className="ct-facts">
          <dt>Name</dt><dd className="mono" title={inspection?.name ?? lane}>{inspection?.name ?? lane}</dd>
          <dt>Image</dt><dd className="mono" title={inspection?.image}>{inspection ? shortImage(inspection.image) : "…"}</dd>
          <dt>State</dt><dd><span className={"ct-state " + (inspection?.status ?? "unknown")}>{inspection?.status ?? "Checking…"}</span></dd>
          <dt>Node</dt><dd className="mono">{inspection?.node ?? (live?.lane ? node.id : "—")}</dd>
        </dl>
        {error && <div className="ct-error" role="alert">{error}</div>}

        <div className="ct-sub">
          <div className="ct-subhead">Listening ports <span className="ct-count">{listeners.length}</span></div>
          {listeners.length === 0 && <div className="ct-empty">No listening TCP ports yet.</div>}
          <ul className="ct-ports">
            {listeners.map((p) => {
              const hostPort = hostPortForContainerPort(inspection, p.port);
              return <li key={p.port + p.address}>
                <span className="ct-port mono">{p.port}</span>
                {hostPort !== null && <span className="ct-proc mono" title={`localhost:${hostPort} → ${p.port}`}>{`localhost:${hostPort} → ${p.port}`}</span>}
                <span className="ct-proc mono" title={`${listenAddress(p)} · ${portProcess(p)}`}>{portProcess(p)}</span>
                {p.reachable
                  ? <button className="ct-open" onClick={() => openPort(p.port)}>Open</button>
                  : <span className="ct-no" title={unreachableHint(p)}>not reachable</span>}
              </li>;
            })}
          </ul>
          <div className="ct-hint">Serve on a published port to make it reachable. Configure ports in Settings → Run.</div>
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

        {browserPort !== null && latestPort !== null ? (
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
            <iframe key={`${latestPort!}-${browserKey}`} className="ct-iframe" src={url} title={`Browser for ${containerShortName(inspection?.name ?? lane ?? "lane")}`} sandbox="allow-forms allow-scripts allow-same-origin allow-popups" />
          </div>
        ) : tabState === "up" && listeners.length === 0 ? (
          <div className="ct-empty">No published ports yet — serve on a port in Settings → Run to open it here.</div>
        ) : null}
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

    {pr && <div className="ct-sub">
      <div className="ct-subhead">Pull request
        <span className={"ct-prstate " + pr.state}>{PR_STATE_LABEL[pr.state]}</span>
      </div>
      <dl className="ct-facts">
        <dt>ID</dt><dd className="mono">{prId(pr)}</dd>
        <dt>Base</dt><dd className="mono" title={pr.base}>{pr.base}</dd>
        <dt>Head</dt><dd className="mono" title={pr.head}>{pr.head}</dd>
        <dt>State</dt><dd>{PR_STATE_LABEL[pr.state]}</dd>
      </dl>
      {prHref(pr) && <a className="ct-gh" href={prHref(pr)!} target="_blank" rel="noopener noreferrer">Open on GitHub ↗</a>}
      <div className="ct-hint mono">head {pr.headSha.slice(0, 12)}</div>
    </div>}
  </div>;
}

/** Small PR state indicator used in the node panel header. */
export function PrChip({ pr }: { pr?: GraphPrInfo }) {
  if (!pr) return null;
  return <span className={"ct-prstate panel-pr " + pr.state} title={`PR ${prId(pr)} · ${PR_STATE_LABEL[pr.state]}`}>
    PR {PR_STATE_LABEL[pr.state]}
  </span>;
}
