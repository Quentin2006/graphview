import "./container.css";
import { useState } from "react";

export interface PreviewFile {
  url: string;
  /** Display name (the output file path) used for the chip label and the iframe title. */
  name: string;
}

/**
 * Embedded preview of a node's .html output(s): a sandboxed iframe plus, for several
 * files, a small chip selector. sandbox is "allow-scripts" ONLY — never allow-same-origin,
 * so previewed content runs in an opaque origin and cannot touch this app's DOM/storage.
 * Chrome reuses the container.css patterns (.ct-head/.ct-mini/.ct-iframe) from ContainerView.
 */
export function HtmlPreview({ files, title }: { files: PreviewFile[]; title: string }) {
  const [sel, setSel] = useState(0);
  const [reloadKey, setReloadKey] = useState(0);
  if (!files.length) return null;
  const current = files[Math.min(sel, files.length - 1)]!;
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
      <iframe key={`${current.url}#${reloadKey}`} className="ct-iframe" src={current.url}
        title={`${title}: ${current.name} preview`} sandbox="allow-scripts" />
    </div>
  );
}
