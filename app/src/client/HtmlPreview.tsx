import "./container.css";
import { useEffect, useState } from "react";
import { humanError } from "./api.ts";

export interface PreviewFile {
  url: string;
  /** Display name (the output file path) used for the chip label and the iframe title. */
  name: string;
}

type ProbeState = "checking" | "ok" | "missing" | "error";

/**
 * Embedded preview of a node's .html output(s): a sandboxed iframe plus, for several
 * files, a small chip selector. sandbox is "allow-scripts" ONLY — never allow-same-origin,
 * so previewed content runs in an opaque origin and cannot touch this app's DOM/storage.
 * Chrome reuses the container.css patterns (.ct-head/.ct-mini/.ct-iframe) from ContainerView.
 *
 * Existence probe: a GET fetch of the selected file first (HEAD is not reliable on the
 * preview route). 404 = not created yet (an empty line, not a raw-JSON iframe); other
 * failures show a humanized error; only a 200 mounts the iframe.
 */
export function HtmlPreview({ files, title }: { files: PreviewFile[]; title: string }) {
  const [sel, setSel] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  const [probe, setProbe] = useState<{ url: string; reloadKey: number; state: ProbeState; error?: string } | null>(null);
  const current = files.length ? files[Math.min(sel, files.length - 1)]! : undefined;
  const probeUrl = current?.url;
  useEffect(() => {
    if (!probeUrl) return;
    const ctl = new AbortController();
    setProbe({ url: probeUrl, reloadKey, state: "checking" });
    void (async () => {
      try {
        const res = await fetch(probeUrl, { signal: ctl.signal });
        await res.body?.cancel().catch(() => undefined);
        if (ctl.signal.aborted) return;
        if (res.status === 404) setProbe({ url: probeUrl, reloadKey, state: "missing" });
        else if (res.ok) setProbe({ url: probeUrl, reloadKey, state: "ok" });
        else setProbe({ url: probeUrl, reloadKey, state: "error", error: `Couldn't load the preview (server replied ${res.status}).` });
      } catch (e) {
        if (ctl.signal.aborted) return;
        setProbe({ url: probeUrl, reloadKey, state: "error", error: humanError(e) });
      }
    })();
    return () => ctl.abort();
  }, [probeUrl, reloadKey]);
  if (!current) return null;
  const state: ProbeState = probe && probe.url === current.url && probe.reloadKey === reloadKey ? probe.state : "checking";
  return (
    <div className="ct">
      <div className="ct-head">
        <span className="ct-title">Preview</span>
        <span className="ct-lane mono" title={current.name}>{current.name}</span>
        <button type="button" className="ct-mini" title="Reload preview" aria-label="Reload preview"
          onClick={() => setReloadKey((k) => k + 1)}>↻</button>
        <button type="button" className="ct-mini" title="Open preview in a new tab" aria-label="Open preview in a new tab"
          onClick={() => window.open(current.url, "_blank", "noopener,noreferrer")}>↗</button>
      </div>
      {files.length > 1 && (
        <div className="ct-subhead" role="group" aria-label="Preview files">
          {files.map((f, i) => (
            <button key={f.url} type="button" className="ct-mini" aria-pressed={i === sel}
              style={i === sel ? { background: "var(--bg-active)", color: "var(--text)", borderColor: "var(--line)" } : undefined}
              title={f.name} onClick={() => setSel(i)}>{f.name}</button>
          ))}
        </div>
      )}
      {state === "checking" && <div className="ct-empty">Checking preview…</div>}
      {state === "missing" && <div className="ct-empty">{current.name} not created yet — it appears here after this node runs.</div>}
      {state === "error" && <div className="ct-error" role="alert">{probe?.error || "Couldn't load the preview."}</div>}
      {state === "ok" && (
        <iframe key={`${current.url}#${reloadKey}`} className="ct-iframe" src={current.url}
          title={`${title}: ${current.name} preview`} sandbox="allow-scripts" />
      )}
    </div>
  );
}
