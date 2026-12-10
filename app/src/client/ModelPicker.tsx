import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import type { ModelOption } from "../shared/settings.ts";
import "./settings.css";
import "./attachments.css";

export interface ModelPickerProps {
  /** A "provider/id" ref, or null for automatic / not chosen. */
  value: string | null;
  onChange: (ref: string | null) => void;
  /** Models of configured providers (see useModels). */
  models: ModelOption[];
  /** Offer a first entry that sets the value to null. */
  allowAuto?: boolean;
  /** Label of the null entry, e.g. "Auto (graph default)". */
  autoLabel?: string;
  /** Small trigger for panel headers. */
  compact?: boolean;
  disabled?: boolean;
  /** Trigger text when value is null and allowAuto is off. */
  placeholder?: string;
  /** Accessible label of the trigger. */
  label?: string;
  /** Shown as a button in the empty state when there are no models at all (opens Settings). */
  onAddModel?: (invoker: HTMLElement | null) => void;
}

const SEARCH_THRESHOLD = 8;
const POP_MARGIN = 8;

interface Entry { key: string; ref: string | null; model?: ModelOption }
interface Place { left: number; top?: number; bottom?: number; width: number; maxHeight: number }

export function ModelPicker({
  value, onChange, models, allowAuto = false, autoLabel = "Auto", compact = false, disabled = false,
  placeholder = "Choose a model", label, onAddModel,
}: ModelPickerProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<Place | null>(null);
  const uid = useId().replace(/:/g, "");
  const listId = `mp-${uid}-list`;
  const optId = (i: number) => `mp-${uid}-opt-${i}`;
  const composingRef = useRef(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);

  const searchable = models.length > SEARCH_THRESHOLD;
  const selected = value ? models.find((m) => m.ref === value) : undefined;
  const unavailable = !!value && !selected;

  // Visible entries, grouped by provider (providers keep the server's order).
  const { entries, groups } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = q
      ? models.filter((m) => `${m.name} ${m.id} ${m.providerName}`.toLowerCase().includes(q))
      : models;
    const out: Entry[] = [];
    if (allowAuto && !q) out.push({ key: "~auto", ref: null });
    const grp: { provider: string; name: string; items: Entry[] }[] = [];
    for (const m of matches) {
      let g = grp.find((x) => x.provider === m.provider);
      if (!g) { g = { provider: m.provider, name: m.providerName, items: [] }; grp.push(g); }
      const e: Entry = { key: m.ref, ref: m.ref, model: m };
      g.items.push(e);
    }
    for (const g of grp) out.push(...g.items);
    return { entries: out, groups: grp };
  }, [models, query, allowAuto]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false); setQuery("");
    if (refocus) trigger.current?.focus();
  }, []);

  const reposition = useCallback(() => {
    const t = trigger.current;
    if (!t) return;
    const r = t.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    const width = Math.min(Math.max(r.width, compact ? 260 : 300), vw - POP_MARGIN * 2);
    // Prefer aligning to the trigger's left edge; if that overflows, align to its right edge, then clamp.
    let left = r.left;
    if (left + width > vw - POP_MARGIN) left = r.right - width;
    left = Math.max(POP_MARGIN, Math.min(left, vw - width - POP_MARGIN));
    const below = vh - r.bottom - POP_MARGIN - 4;
    const above = r.top - POP_MARGIN - 4;
    const flip = below < 220 && above > below;
    const maxHeight = Math.max(140, Math.min(360, flip ? above : below));
    setPlace(flip
      ? { left, bottom: vh - r.top + 4, width, maxHeight }
      : { left, top: r.bottom + 4, width, maxHeight });
  }, [compact]);

  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    reposition();
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => {
      const n = e.target as Node;
      if (pop.current?.contains(n) || trigger.current?.contains(n)) return;
      close(false);
    };
    const move = () => reposition();
    document.addEventListener("mousedown", down);
    window.addEventListener("resize", move);
    window.addEventListener("scroll", move, true);
    return () => {
      document.removeEventListener("mousedown", down);
      window.removeEventListener("resize", move);
      window.removeEventListener("scroll", move, true);
    };
  }, [open, close, reposition]);

  // Focus the search box (or the list) once the popover is placed; start on the current value.
  useEffect(() => {
    if (!open || !place) return;
    if (searchable) search.current?.focus(); else list.current?.focus();
  }, [open, !!place, searchable]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { setActive((a) => Math.min(a, Math.max(0, entries.length - 1))); }, [entries.length]);

  const openMenu = () => {
    if (disabled) return;
    const i = entries.findIndex((e) => e.ref === value);
    setActive(i >= 0 ? i : 0);
    setOpen(true);
  };

  // Keep the active row visible.
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [open, active, place]);

  const choose = (e: Entry) => { onChange(e.ref); close(true); };

  // Listbox keyboard (Palette pattern): focus stays on the search input / list container
  // while arrows move the active descendant (aria-activedescendant); Enter selects it.
  const onKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === "ArrowDown") { e.preventDefault(); if (entries.length) setActive((a) => (a + 1) % entries.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); if (entries.length) setActive((a) => (a - 1 + entries.length) % entries.length); }
    else if (e.key === "Home" && !searchable) { e.preventDefault(); setActive(0); }
    else if (e.key === "End" && !searchable) { e.preventDefault(); setActive(Math.max(0, entries.length - 1)); }
    else if (e.key === "Enter") {
      if (e.repeat || composingRef.current || e.nativeEvent.isComposing) return;
      e.preventDefault();
      const en = entries[Math.min(active, Math.max(0, entries.length - 1))];
      if (en) choose(en);
    }
    else if (e.key === "Tab") close(false);
  };

  const onTriggerKey = (e: ReactKeyboardEvent) => {
    if (e.key === "Escape" && open) { e.preventDefault(); e.stopPropagation(); close(true); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); if (!open) openMenu(); }
  };

  let text: string;
  if (!value) text = allowAuto ? autoLabel : placeholder;
  else text = selected ? selected.name : value;

  const style: CSSProperties | undefined = place
    ? { left: place.left, top: place.top, bottom: place.bottom, width: place.width, maxHeight: place.maxHeight }
    : { visibility: "hidden", left: 0, top: 0 };

  let idx = -1;
  return (
    <>
      <button ref={trigger} type="button" disabled={disabled} aria-haspopup="listbox" aria-expanded={open} aria-label={label}
        className={`mp-trigger${compact ? " compact" : ""}${open ? " open" : ""}${!value && !allowAuto ? " empty" : ""}${unavailable ? " unavailable" : ""}`}
        title={value ?? undefined}
        onClick={() => (open ? close(false) : openMenu())} onKeyDown={onTriggerKey}>
        <span className="mp-text">{text}</span>
        {unavailable && <span className="mp-badge">unavailable</span>}
        {!compact && selected && <span className="mp-sub">{selected.providerName}</span>}
        <svg className="mp-caret" viewBox="0 0 16 16" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>
      </button>
      {open && createPortal(
        <div ref={pop} className="mp-pop" style={style} onKeyDown={onKey}>
          {searchable && (
            <input ref={search} className="txt mp-search" value={query} placeholder="Search models…" spellCheck={false}
              aria-label="Search models" role="combobox" aria-expanded="true" aria-controls={listId}
              aria-activedescendant={entries.length ? optId(Math.min(active, entries.length - 1)) : undefined}
              onChange={(e) => { setQuery(e.target.value); setActive(0); }}
              onCompositionStart={() => { composingRef.current = true; }}
              onCompositionEnd={() => { composingRef.current = false; }} />
          )}
          <div ref={list} id={listId} className="mp-list" role="listbox" tabIndex={-1}
            aria-activedescendant={entries.length ? optId(Math.min(active, entries.length - 1)) : undefined}
            style={{ maxHeight: place ? place.maxHeight - (searchable ? 44 : 0) : undefined }}>
            {unavailable && (
              <div className="mp-note">
                <b>{value}</b> is not available: its provider is not signed in or no longer lists it.
              </div>
            )}
            {allowAuto && !query.trim() && (() => {
              idx++;
              const i = idx;
              return (
                <div data-i={i} id={optId(i)} role="option" aria-selected={value === null}
                  className={`mp-item${i === active ? " active" : ""}${value === null ? " sel" : ""}`}
                  onMouseMove={() => setActive(i)} onClick={() => choose(entries[i]!)}>
                  <span className="mp-name">{autoLabel}</span>
                </div>
              );
            })()}
            {groups.map((g) => (
              <div key={g.provider} role="group" aria-label={g.name}>
                <div className="mp-group">{g.name}</div>
                {g.items.map((en) => {
                  idx++;
                  const i = idx;
                  const m = en.model!;
                  return (
                    <div key={en.key} data-i={i} id={optId(i)} role="option" aria-selected={m.ref === value}
                      className={`mp-item${i === active ? " active" : ""}${m.ref === value ? " sel" : ""}`}
                      title={m.ref} onMouseMove={() => setActive(i)} onClick={() => choose(en)}>
                      <span className="mp-name">{m.name}</span>
                      {m.name !== m.id && <span className="mp-id">{m.id}</span>}
                      {m.images && (
                        <span className="mp-vision" title="Can read images (screenshots)">
                          <svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" /></svg>
                          vision
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
            {!entries.length && (models.length
              ? <div className="mp-empty">No models match.</div>
              : <div className="mp-empty">No models yet.{onAddModel && <>{" "}
                  <button type="button" className="sm" onClick={(e) => { setOpen(false); onAddModel(e.currentTarget); }}>Add a model in Settings</button></>}</div>)}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
