import { useEffect, useRef } from "react";
import type { PreflightResult } from "../shared/preflight.ts";

const MARK = { pass: "✓", warn: "⚠", fail: "✕" } as const;

/**
 * The run-preflight sheet (A4): one row per check with its fix. "Start anyway" is
 * offered only when nothing failed (the caller passes onStartAnyway); failures
 * block the start outright.
 */
export function PreflightSheet({ preflight, onClose, onStartAnyway }: {
  preflight: PreflightResult;
  onClose: () => void;
  /** Present (and enabled) only for a warn-only sheet. */
  onStartAnyway?: () => void;
}) {
  const downOnBackdrop = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  const fails = preflight.items.filter((i) => i.status === "fail");
  return (
    <div className="set-backdrop"
      onMouseDown={(e) => { downOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={(e) => { if (e.target === e.currentTarget && downOnBackdrop.current) onClose(); }}>
      <div className="set-dialog" role="dialog" aria-modal="true" aria-label="Before this run starts"
        style={{ display: "block", maxWidth: 520 }}>
        <h2 style={{ marginTop: 0 }}>Before this run starts</h2>
        <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
          {preflight.items.map((i) => (
            <li key={i.id} style={{ padding: "6px 0", borderTop: "1px solid var(--border, #8883)" }}>
              <span aria-hidden="true">{MARK[i.status]} </span>
              <strong>{i.status === "fail" ? "Fail" : i.status === "warn" ? "Warning" : "Pass"}: {i.label}.</strong>{" "}
              <span>{i.detail}</span>
              {i.fix && i.status !== "pass" && <div className="set-note" style={{ marginTop: 2 }}>Fix: {i.fix}</div>}
            </li>
          ))}
        </ul>
        <div className="set-actions" style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 12 }}>
          <button type="button" className="sm" onClick={onClose}>Close</button>
          {onStartAnyway && !fails.length && (
            <button type="button" className="sm primary" onClick={onStartAnyway}>Start anyway</button>
          )}
        </div>
      </div>
    </div>
  );
}
