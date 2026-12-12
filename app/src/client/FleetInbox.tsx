// F1 fleet "needs you" inbox: every item across all projects waiting on the user,
// with inline actions (answer / allow / deny / retry / approve / open) and an
// attention-tour mode (j/k or arrows to step, Enter to act, n/N counter).

import { useEffect, useRef, useState } from "react";
import { clampTourIndex, tourKeyAction, tourStep, type FleetItem } from "../shared/fleetInbox.ts";
import { humanError } from "./api.ts";
import "./fleetInbox.css";

export interface FleetInboxActions {
  onAnswer: (item: FleetItem, text: string) => Promise<void>;
  onDecideHeld: (item: FleetItem, allow: boolean) => Promise<void>;
  onRetry: (item: FleetItem) => Promise<void>;
  onApprove: (item: FleetItem) => Promise<void>;
  onDiscard: (item: FleetItem) => Promise<void>;
  onOpen: (item: FleetItem) => void;
  onClose: () => void;
}

const KIND_LABEL: Record<FleetItem["kind"], string> = {
  question: "Question", held: "Approval needed", failed: "Failed", raise: "Needs you",
  proposal: "Proposal", "skill-proposal": "Skill proposal",
};

const optionLabel = (o: string | { id: string; label: string }) => (typeof o === "string" ? o : o.label);
const optionId = (o: string | { id: string; label: string }) => (typeof o === "string" ? o : o.id);

export function FleetInbox({ items, actions }: { items: FleetItem[]; actions: FleetInboxActions }) {
  const [tour, setTour] = useState(false);
  const [index, setIndex] = useState(0);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const indexRef = useRef(index);
  indexRef.current = index;
  const dialogRef = useRef<HTMLDivElement>(null);

  // Focus the dialog on open (so Escape/Enter work before any click inside) and restore focus on close.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    return () => { if (prev && prev !== document.body) prev.focus(); };
  }, []);
  useEffect(() => { if (tour) dialogRef.current?.focus(); }, [tour]);
  useEffect(() => {
    const onEscape = (e: KeyboardEvent) => { if (e.key === "Escape") actions.onClose(); };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  }, [actions]);
  const clamped = clampTourIndex(index, items.length);
  const current = tour ? items[clamped] : undefined;

  const act = async (item: FleetItem, run: () => Promise<void>) => {
    if (busyId) return;
    setBusyId(item.id); setError("");
    try {
      await run();
      setDrafts((d) => { const next = { ...d }; delete next[item.id]; return next; });
    } catch (e) { setError(humanError(e)); }
    finally { setBusyId(null); }
  };

  /** The tour's Enter action: answer (needs text/an option), allow, retry, or approve. */
  const primary = (item: FleetItem) => {
    const draft = (drafts[item.id] ?? "").trim();
    switch (item.kind) {
      case "question":
        if (draft) void act(item, () => actions.onAnswer(item, draft));
        break;
      case "held": void act(item, () => actions.onDecideHeld(item, true)); break;
      case "failed": case "raise": void act(item, () => actions.onRetry(item)); break;
      case "proposal": case "skill-proposal": void act(item, () => actions.onApprove(item)); break;
    }
  };

  useEffect(() => {
    if (!tour) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      // Typing in the answer box handles its own Enter; an item button's Enter clicks it natively.
      // Buttons outside the item (tour toggle, close, header) must not: Enter acts on the tour item.
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT")) return;
      const action = tourKeyAction(e.key);
      if (!action) return;
      if (t?.tagName === "BUTTON" && t.closest(".fleet-item") && action === "act") return;
      e.preventDefault();
      if (action === "act") { const it = items[clampTourIndex(indexRef.current, items.length)]; if (it) primary(it); }
      else setIndex(tourStep(indexRef.current, action, items.length));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tour, items, drafts, busyId]);

  const renderItem = (item: FleetItem) => {
    const busy = busyId === item.id;
    const draft = drafts[item.id] ?? "";
    const answer = (text: string) => { if (text.trim()) void act(item, () => actions.onAnswer(item, text.trim())); };
    return (
      <li key={item.id} className="fleet-item" data-kind={item.kind}>
        <div className="fleet-head">
          <span className="fleet-kind">{KIND_LABEL[item.kind]}</span>
          <span className="fleet-where">
            {item.projectName} / {item.graphTitle ?? item.graph}
            {item.node ? ` · ${item.nodeTitle ?? item.node}` : ""}
          </span>
        </div>
        <pre className="fleet-text">{item.text}</pre>
        {item.kind === "question" && (
          <div className="fleet-actions">
            {(item.options ?? []).map((o) => (
              <button key={optionId(o)} type="button" className="sm" disabled={busy}
                onClick={() => answer(optionId(o))}>{optionLabel(o)}</button>
            ))}
            <form className="fleet-answer" onSubmit={(e) => { e.preventDefault(); answer(draft); }}>
              <input aria-label={`Answer for ${item.node ?? item.graph}`} placeholder="Your answer…"
                value={draft} disabled={busy}
                onChange={(e) => setDrafts((d) => ({ ...d, [item.id]: e.target.value }))} />
              <button type="submit" className="sm primary" disabled={busy || !draft.trim()}>Answer</button>
            </form>
          </div>
        )}
        {item.kind === "held" && (
          <div className="fleet-actions">
            <button type="button" className="primary sm" disabled={busy}
              onClick={() => void act(item, () => actions.onDecideHeld(item, true))}>Allow once</button>
            <button type="button" className="danger sm" disabled={busy}
              onClick={() => void act(item, () => actions.onDecideHeld(item, false))}>Deny</button>
          </div>
        )}
        {(item.kind === "failed" || item.kind === "raise") && (
          <div className="fleet-actions">
            <button type="button" className="primary sm" disabled={busy}
              onClick={() => void act(item, () => actions.onRetry(item))}>Retry</button>
            <button type="button" className="sm" disabled={busy} onClick={() => actions.onOpen(item)}>Open</button>
          </div>
        )}
        {(item.kind === "proposal" || item.kind === "skill-proposal") && (
          <div className="fleet-actions">
            <button type="button" className="primary sm" disabled={busy}
              onClick={() => void act(item, () => actions.onApprove(item))}>Approve</button>
            <button type="button" className="danger sm" disabled={busy}
              onClick={() => void act(item, () => actions.onDiscard(item))}>{item.kind === "proposal" ? "Discard" : "Reject"}</button>
            <button type="button" className="sm" disabled={busy} onClick={() => actions.onOpen(item)}>Open</button>
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="fleet-backdrop" onClick={actions.onClose}>
      <div ref={dialogRef} tabIndex={-1} className="fleet-dialog" role="dialog" aria-modal="true" aria-label="Needs you across all projects"
        onClick={(e) => e.stopPropagation()}>
        <div className="fleet-top">
          <h2>Needs you <span className="fleet-count" aria-label={`${items.length} waiting`}>{items.length}</span></h2>
          <span className="fleet-tour-ctl">
            <button type="button" className="sm" aria-pressed={tour} disabled={!items.length}
              onClick={() => { setTour((t) => !t); setIndex(0); }}>
              {tour ? "Exit tour" : "Attention tour"}
            </button>
            <button type="button" className="iconbtn" aria-label="Close needs-you inbox" onClick={actions.onClose}>×</button>
          </span>
        </div>
        {error && <div className="errors" role="alert">{error}</div>}
        {!items.length ? (
          <p className="fleet-empty">Nothing is waiting on you in any project.</p>
        ) : tour && current ? (
          <>
            <div className="fleet-tourbar">
              <button type="button" className="sm" disabled={clamped === 0}
                onClick={() => setIndex(tourStep(clamped, "prev", items.length))}>‹ Prev (k)</button>
              <span className="fleet-counter" aria-live="polite">{clamped + 1}/{items.length}</span>
              <button type="button" className="sm" disabled={clamped >= items.length - 1}
                onClick={() => setIndex(tourStep(clamped, "next", items.length))}>Next (j) ›</button>
            </div>
            <ul className="fleet-list">{renderItem(current)}</ul>
            <p className="fleet-hint">j/k or arrows to step · Enter to act · Esc to close</p>
          </>
        ) : (
          <ul className="fleet-list">{items.map(renderItem)}</ul>
        )}
      </div>
    </div>
  );
}
