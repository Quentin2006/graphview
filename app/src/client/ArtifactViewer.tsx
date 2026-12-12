import { useEffect, useState, type ReactNode } from "react";
import { Markdown } from "./Markdown.tsx";
import "./artifact.css";

export interface ArtifactFile { name: string; url: string }
type Loaded = { url: string; state: "loading" } | { url: string; state: "error"; error: string }
  | { url: string; state: "ready"; mime: string; text?: string };
const TEXT_LIMIT = 500_000;
const CSV_ROW_LIMIT = 1000;

/** RFC 4180 style parser: quoted commas, quotes and newlines are supported. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"' && cell.length === 0) quoted = true;
    else if (ch === ",") { row.push(cell); cell = ""; }
    else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += ch;
  }
  if (cell.length || row.length || text.endsWith(",")) { row.push(cell); rows.push(row); }
  return rows;
}

export function renderArtifactContent(mime: string, text: string, url: string, name: string): ReactNode {
  if (mime.startsWith("image/")) return <img className="artifact-image" src={url} alt={name} />;
  if (mime === "application/pdf") return <iframe className="artifact-pdf" src={url} title={name} sandbox="allow-scripts" />;
  if (mime === "text/markdown") return <div className="artifact-markdown"><Markdown text={text} /></div>;
  if (mime === "application/json") {
    try { return <div className="artifact-json-root"><JsonValue label={name} value={JSON.parse(text)} /></div>; }
    catch { return <pre className="artifact-text">{text}</pre>; }
  }
  if (mime === "text/csv") return <CsvTable text={text} />;
  return <pre className="artifact-text">{text || "(empty file)"}</pre>;
}

function JsonValue({ value, label, depth = 0 }: { value: unknown; label: string; depth?: number }) {
  if (value !== null && typeof value === "object") {
    const entries = Array.isArray(value) ? value.map((v, i) => [String(i), v] as const) : Object.entries(value as Record<string, unknown>);
    return <details className="artifact-json" open={depth === 0}>
      <summary>{label}: {Array.isArray(value) ? `Array(${entries.length})` : `Object(${entries.length})`}</summary>
      <div className="artifact-json-children">{entries.map(([key, child]) => <JsonValue key={key} label={Array.isArray(value) ? `[${key}]` : key} value={child} depth={depth + 1} />)}</div>
    </details>;
  }
  return <div className="artifact-json-leaf"><span>{label}: </span><code>{value === null ? "null" : String(value)}</code></div>;
}

export function ArtifactViewer({ files }: { files: ArtifactFile[] }) {
  const [selected, setSelected] = useState(0);
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const current = files[Math.min(selected, files.length - 1)];
  useEffect(() => {
    if (!current) return;
    const controller = new AbortController();
    setLoaded({ url: current.url, state: "loading" });
    void (async () => {
      try {
        const response = await fetch(current.url, { signal: controller.signal });
        if (!response.ok) throw new Error(response.status === 404 ? "This output has not been created yet." : `Couldn't load this output (server replied ${response.status}).`);
        const mime = (response.headers.get("content-type") ?? "text/plain").split(";")[0]!.toLowerCase();
        const textType = mime.startsWith("text/") || mime === "application/json";
        const text = textType ? (await response.text()).slice(0, TEXT_LIMIT) : undefined;
        if (!textType) await response.body?.cancel().catch(() => undefined);
        if (!controller.signal.aborted) setLoaded({ url: current.url, state: "ready", mime, ...(text !== undefined ? { text } : {}) });
      } catch (error) {
        if (!controller.signal.aborted) setLoaded({ url: current.url, state: "error", error: error instanceof Error ? error.message : "Couldn't load this output." });
      }
    })();
    return () => controller.abort();
  }, [current?.url]);

  if (!current) return <div className="artifact-empty">No output files are declared.</div>;
  const active = loaded?.url === current.url ? loaded : { url: current.url, state: "loading" as const };
  const truncated = active.state === "ready" && active.text !== undefined && active.text.length >= TEXT_LIMIT;
  return <section className="artifact-viewer" aria-label="Output artifacts">
    <div className="artifact-files" role="group" aria-label="Output files">
      {files.map((file, i) => <button key={file.url} type="button" aria-pressed={i === selected}
        className={i === selected ? "active" : undefined} title={file.name} onClick={() => setSelected(i)}>{file.name}</button>)}
    </div>
    <div className="artifact-toolbar"><strong title={current.name}>{current.name}</strong>
      <a href={current.url} download={current.name}>Download</a></div>
    {active.state === "loading" && <div className="artifact-empty">Loading output…</div>}
    {active.state === "error" && <div role="alert" className="artifact-error">{active.error}</div>}
    {active.state === "ready" && active.text !== undefined && <>
      {truncated && <p className="artifact-truncated">Showing the first {TEXT_LIMIT.toLocaleString()} characters.</p>}
      {renderArtifactContent(active.mime, active.text, current.url, current.name)}
    </>}
    {active.state === "ready" && active.text === undefined && renderArtifactContent(active.mime, "", current.url, current.name)}
  </section>;
}

function CsvTable({ text }: { text: string }) {
  const allRows = parseCsv(text);
  const rows = allRows.slice(0, CSV_ROW_LIMIT + 1);
  const [header = [], ...body] = rows;
  return <div className="artifact-table-wrap"><table className="artifact-table"><thead><tr>{header.map((cell, i) => <th key={i}>{cell}</th>)}</tr></thead>
    <tbody>{body.slice(0, CSV_ROW_LIMIT).map((row, ri) => <tr key={ri}>{header.map((_, ci) => <td key={ci}>{row[ci] ?? ""}</td>)}</tr>)}</tbody></table>
    {allRows.length > CSV_ROW_LIMIT + 1 && <p className="artifact-truncated">Showing the first {CSV_ROW_LIMIT.toLocaleString()} rows.</p>}
  </div>;
}
