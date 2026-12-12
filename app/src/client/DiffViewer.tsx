import "./diff-viewer.css";
import { useEffect, useMemo, useRef, useState } from "react";
import { diffTargets, diffTotals, isLargeFile, moveTarget, parseUnifiedDiff, sideBySideRows, type DiffLine, type DiffLineAnchor, type FileDiff } from "./fileDiff.ts";
import { useIsMobile } from "./mobile.ts";

const STATUS_BADGE: Record<FileDiff["status"], string> = { added: "A", modified: "M", deleted: "D", renamed: "R" };

type CommentHandler = (rawIndex: number, anchor: DiffLineAnchor) => void;

function LineCell({ line, file, hunk, side, onLineComment }: {
  line: DiffLine | null; file: FileDiff; hunk: string; side: "old" | "new" | "uni"; onLineComment?: CommentHandler;
}) {
  if (!line) return <div className={"dv-cell empty " + side} aria-hidden="true" />;
  const no = side === "old" ? line.oldLine : side === "new" ? line.newLine : null;
  const cls = "dv-cell " + side + (line.kind === "add" ? " add" : line.kind === "del" ? " del" : " ctx");
  const inner = side === "uni"
    ? <><span className="dv-no">{line.oldLine ?? ""}</span><span className="dv-no">{line.newLine ?? ""}</span><span className="dv-sign">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : ""}</span><span className="dv-text">{line.text || " "}</span></>
    : <><span className="dv-no">{no ?? ""}</span><span className="dv-text">{line.text || " "}</span></>;
  if (!onLineComment) return <div className={cls}>{inner}</div>;
  const act = () => onLineComment(line.rawIndex, { file: file.path, oldLine: line.oldLine, newLine: line.newLine, rawIndex: line.rawIndex, hunk });
  return (
    <div className={cls + " commentable"} role="button" tabIndex={0} title="Comment on this line" aria-label={`Comment on line ${no ?? line.rawIndex}`}
      onClick={act}
      onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); } }}>
      {inner}
    </div>
  );
}

/**
 * Reviewable unified diff (D5): file tree with per-file counts/status, unified ↔ side-by-side,
 * per-file collapse, large-file guard, binary placeholder, j/k (files) and n/p (hunks) navigation.
 * `onLineComment` (D4) receives the raw diff line index plus its file/line anchor in both modes.
 */
export function DiffViewer({ diff, truncated, onLineComment }: { diff: string; truncated?: boolean; onLineComment?: CommentHandler }) {
  const files = useMemo(() => parseUnifiedDiff(diff), [diff]);
  const totals = useMemo(() => diffTotals(files), [files]);
  const targets = useMemo(() => diffTargets(files), [files]);
  const mobile = useIsMobile();
  const [mode, setMode] = useState<"unified" | "split">("unified");
  const effectiveMode = mobile ? "unified" : mode;
  const signature = files.map((f) => `${f.path}:${f.added}/${f.removed}:${f.hunks.length}`).join("|");
  const [collapsed, setCollapsed] = useState<ReadonlySet<number>>(new Set());
  const [loaded, setLoaded] = useState<ReadonlySet<number>>(new Set());
  const [activeTarget, setActiveTarget] = useState(-1);
  const fileRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hunkRefs = useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => { // new diff: large files start guarded/collapsed, selection resets
    setCollapsed(new Set(files.flatMap((f, i) => (isLargeFile(f) ? [i] : []))));
    setLoaded(new Set());
    setActiveTarget(-1);
    // signature (not the array) so a poll returning identical content keeps the reader's place
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [signature]);

  const toggleFile = (i: number) => setCollapsed((cur) => { const n = new Set(cur); if (!n.delete(i)) n.add(i); return n; });
  const expandFile = (i: number) => setCollapsed((cur) => { if (!cur.has(i)) return cur; const n = new Set(cur); n.delete(i); return n; });

  const focusTarget = (idx: number) => {
    const t = targets[idx]; if (!t) return;
    setActiveTarget(idx); expandFile(t.fileIndex);
    requestAnimationFrame(() => {
      const hunkEl = hunkRefs.current[idx];
      if (hunkEl) { hunkEl.focus(); return; }
      fileRefs.current[t.fileIndex]?.focus();
    });
  };
  const moveFile = (delta: number) => {
    const curFile = activeTarget >= 0 ? targets[activeTarget]?.fileIndex ?? -1 : -1;
    const seen: number[] = [];
    files.forEach((_, i) => seen.push(i));
    const next = moveTarget(seen.indexOf(curFile), delta, seen.length);
    const fileIndex = seen[next]; if (fileIndex === undefined) return;
    const ti = targets.findIndex((t) => t.fileIndex === fileIndex);
    setActiveTarget(ti);
    expandFile(fileIndex);
    requestAnimationFrame(() => fileRefs.current[fileIndex]?.focus());
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target as HTMLElement)?.isContentEditable) return;
    const k = e.key.toLowerCase();
    if (k === "j") { e.preventDefault(); moveFile(1); }
    else if (k === "k") { e.preventDefault(); moveFile(-1); }
    else if (k === "n") { e.preventDefault(); focusTarget(moveTarget(activeTarget, 1, targets.length)); }
    else if (k === "p") { e.preventDefault(); focusTarget(moveTarget(activeTarget, -1, targets.length)); }
  };

  return (
    <div className="dv" tabIndex={0} role="region" aria-label="Diff viewer. Press j or k to move between files, n or p between hunks." onKeyDown={onKeyDown}>
      <div className="dv-toolbar">
        <span className="dv-totals">{totals.files} file{totals.files === 1 ? "" : "s"} · <span className="dv-add">+{totals.added}</span> <span className="dv-del">−{totals.removed}</span></span>
        <span className="dv-modes" role="group" aria-label="Diff display mode">
          <button type="button" aria-pressed={effectiveMode === "unified"} onClick={() => setMode("unified")}>Unified</button>
          <button type="button" aria-pressed={effectiveMode === "split"} disabled={mobile}
            title={mobile ? "Side-by-side is not available on small screens" : undefined}
            onClick={() => setMode("split")}>Side-by-side</button>
        </span>
      </div>
      {truncated && <div className="dv-note" role="note">Full diff truncated by the server.</div>}
      {files.map((f, fi) => {
        const isCollapsed = collapsed.has(fi);
        const guarded = isLargeFile(f) && !loaded.has(fi);
        const shown = !isCollapsed && !guarded;
        const label = f.status === "renamed" && f.oldPath ? `${f.oldPath} → ${f.path}` : f.path;
        return (
          <section key={fi} className="dv-file" aria-label={label}>
            <button type="button" className="dv-filehead" aria-expanded={shown || guarded ? !isCollapsed : false}
              ref={(el) => { fileRefs.current[fi] = el; }} onClick={() => toggleFile(fi)}
              title={`${f.status}: ${label}`}>
              <span className={"dv-badge " + f.status} aria-hidden="true">{STATUS_BADGE[f.status]}</span>
              <span className="dv-sr">{f.status} </span>
              <span className="dv-path">{label}</span>
              {f.binary
                ? <span className="dvbinary">binary</span>
                : <span className="dv-counts"><span className="dv-add">+{f.added}</span> <span className="dv-del">−{f.removed}</span></span>}
            </button>
            {f.binary && !isCollapsed && <div className="dv-placeholder">Binary file — no preview available.</div>}
            {guarded && !f.binary && (
              <div className="dv-placeholder">
                Large file ({f.totalLines} changed lines) — not shown.
                <button type="button" className="sm" onClick={() => { setLoaded((c) => new Set(c).add(fi)); expandFile(fi); }}>Load anyway</button>
              </div>
            )}
            {shown && !f.binary && f.hunks.map((h, hi) => {
              const targetIdx = targets.findIndex((t) => t.fileIndex === fi && t.hunkIndex === hi);
              const active = targetIdx === activeTarget;
              return (
                <div key={hi} className="dv-hunk">
                  <div className={"dv-hunkhead" + (active ? " active" : "")} tabIndex={-1}
                    ref={(el) => { if (targetIdx >= 0) hunkRefs.current[targetIdx] = el; }}
                    aria-label={`Hunk ${hi + 1} of ${f.path}: ${h.header}`}>{h.header}</div>
                  {effectiveMode === "unified"
                    ? h.lines.map((l, li) => <LineCell key={li} line={l} file={f} hunk={h.header} side="uni" onLineComment={onLineComment} />)
                    : sideBySideRows(h).map((r, ri) => (
                      <div key={ri} className="dv-row2">
                        <LineCell line={r.oldSide} file={f} hunk={h.header} side="old" onLineComment={onLineComment} />
                        <LineCell line={r.newSide} file={f} hunk={h.header} side="new" onLineComment={onLineComment} />
                      </div>
                    ))}
                </div>
              );
            })}
          </section>
        );
      })}
    </div>
  );
}
