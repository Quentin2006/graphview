import "./panel.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode, type TouchEvent as ReactTouchEvent } from "react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { SkillProposal, SkillSummary } from "../shared/skills.ts";
import type { LibrarySummary } from "../shared/library.ts";
import { diffGraph, lineDiff } from "../shared/graphdiff.ts";
import { graphAccessFlags, type AccessFlag } from "./proposalDiff.ts";
import { PlanDiagram } from "./PlanDiagram.tsx";
import type { ArchitectAction, GraphPrInfo, LiveInboxItem, LiveNode, NodeEvidence } from "../shared/runstate.ts";
import { nodeKind, validateGraph } from "../shared/validate.ts";
import { duplicateNode as duplicateNodeOp, removeNodes } from "../shared/graphEdit.ts";
import { attemptLabel, conditionChoice, conditionRoutesLabel, joinModeLabel, kindLabel, milestoneSpecLabel, outputTail, pickByLabel, pickQuestionOptions, usageLabel, usageTitle, type LiveConditionFields } from "./kinds.ts";
import type { ArchItem, StreamEvent } from "../shared/arch.ts";
import { ApiError, humanError, type ProjectApi, type Proposal } from "./api.ts";
import { displayStatus, isHeldStatus, ST, type RunNodeStatus } from "./status.ts";
import { Markdown } from "./Markdown.tsx";
import { AttachButton, AttachmentStrip, ChatImages, pasteImages, useAttachments, useDropZone } from "./Attachments.tsx";
import { ActionCard, DiffView, RaisedMarker, StepsGroup } from "./Timeline.tsx";
import { raisedMarkers, statusNote, weaveActions, type Block, type StepsBlock } from "./timeline.ts";
import { findMatches, outlineEntries, stepMatch } from "./conversationNav.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { GraphNodeEditor } from "./GraphNodeEditor.tsx";
import { getSettings, useModels, type ModelOption } from "./settingsApi.ts";
import { FRESH_RETRY_TITLE, lastModelErrorLine, providerCooldownLines, resumeNotice, retryLabels } from "./resume.ts";
import { filterMentions, insertMention, mentionQueryAt, splitMentions, type MentionQuery } from "./mentions.ts";
import { ContainerView, PrChip } from "./ContainerView.tsx";
import { HtmlPreview } from "./HtmlPreview.tsx";
import { containerShortName, effectiveIsolation } from "./container.ts";
import { createDraftPersist, type DraftPersist } from "./draftPersist.ts";
import { latestOpenInterview, stripPlanningBlock } from "../shared/planning.ts";
import { PlanningInterviewForm, ProposalHistory } from "./Planning.tsx";

const errText = (e: unknown): string => humanError(e);

/** Browser online state (navigator.onLine + online/offline events); true when unknown. */
function useOnline(): boolean {
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => { window.removeEventListener("online", on); window.removeEventListener("offline", off); };
  }, []);
  return online;
}

/* Composer draft persistence: localStorage keys `graphview:draft:<kind>:<graphKey>[:<nodeId>]`,
   values JSON-encoded. Invalid JSON is pruned on read; texts over the cap are never persisted. */
const DRAFT_CAP = 100_000;
const draftKey = (kind: string, graphKey: string, nodeId?: string) =>
  `graphview:draft:${kind}:${graphKey}${nodeId ? `:${nodeId}` : ""}`;
function lsDraftRemove(key: string) { try { localStorage.removeItem(key); } catch { /* storage unavailable */ } }
function lsDraftText(key: string): string {
  let raw: string | null = null;
  try { raw = localStorage.getItem(key); } catch { return ""; }
  if (raw === null) return "";
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "string") return parsed.length <= DRAFT_CAP ? parsed : "";
  } catch { /* fall through: prune below */ }
  lsDraftRemove(key); // invalid JSON (or wrong shape): prune so it is not retried forever
  return "";
}
/** Persist a composer text debounced; an empty text clears the saved draft immediately. */
function usePersistDraftText(key: string, value: string) {
  const persist = useRef<DraftPersist | null>(null);
  if (!persist.current) persist.current = createDraftPersist((k, v) => {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage unavailable */ }
  });
  useEffect(() => {
    if (!value) { persist.current!.cancel(); lsDraftRemove(key); return; }
    if (value.length > DRAFT_CAP) { persist.current!.cancel(); return; } // skip persist: oversized drafts stay out of localStorage
    persist.current!.schedule(key, value);
  }, [key, value]);
  // The panel is remounted by key on graph/node switches: write the pending edit instead of dropping it.
  useEffect(() => () => persist.current!.flush(), [key]);
}

/** "anthropic/claude-sonnet-4-5" -> its display name from the model list, else the part after the slash. */
function modelShort(ref: string | null | undefined, models: ModelOption[]): string {
  if (!ref) return "";
  return models.find((m) => m.ref === ref)?.name ?? ref.slice(ref.indexOf("/") + 1);
}

const NO_VISION = "This model cannot read images - pick a vision model";
/** A message when the chosen model is known not to accept images; null while unknown or loading (never blocks). */
function visionBlock(models: ModelOption[], ref: string | null | undefined): string | null {
  const m = ref ? models.find((x) => x.ref === ref) : undefined;
  return m && !m.images ? NO_VISION : null;
}

type OpenSettings = (tab: "models", invoker: HTMLElement | null) => void;

function Errors({ errors }: { errors: string[] }) {
  return errors.length ? <ul className="errors">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null;
}

const isNoModelError = (e: string) => /no model|open Settings/i.test(e);

/** Unified no-model line with a real Settings button (Architect + New graph). */
function NoModelError({ onOpenSettings }: { onOpenSettings?: OpenSettings }) {
  return <div className="errors" role="alert">No model connected. Add one in Settings → Models.{" "}
    <button type="button" className="sm" onClick={(e) => onOpenSettings?.("models", e.currentTarget)}>Add a model in Settings</button></div>;
}

/** Kept-mounted panels release their SSE socket while hidden: the browser caps connections per origin. */
export function panelStreamUrl(url: string, hidden: boolean): string {
  return hidden ? "" : url;
}

/** Live transcript over SSE: snapshot first, then item/delta/remove/busy. */
export function useConversationStream(url: string, onSettled: () => void, conversationId?: number | null) {
  const [items, setItems] = useState<ArchItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [connected, setConnected] = useState(true);
  const settled = useRef(onSettled);
  settled.current = onSettled;

  useEffect(() => {
    setItems([]);
    setBusy(false);
    if (!url) return;
    const es = new EventSource(url);
    const data = <T,>(e: MessageEvent): T => JSON.parse(e.data) as T;
    const upsert = (item: ArchItem) =>
      setItems((prev) => {
        const i = prev.findIndex((p) => p.id === item.id);
        return i < 0 ? [...prev, item] : prev.map((p) => (p.id === item.id ? item : p));
      });
    es.addEventListener("snapshot", (e) => {
      const x = data<Extract<StreamEvent, { type: "snapshot" }>>(e);
      setItems(x.items);
      setBusy(x.busy);
      if (!x.busy) settled.current();
    });
    es.addEventListener("item", (e) => {
      const x = data<Extract<StreamEvent, { type: "item" }>>(e);
      upsert(x.item);
      if (x.item.kind === "tool" && x.item.name === "propose_graph" && x.item.status !== "running") settled.current();
    });
    es.addEventListener("delta", (e) => {
      const x = data<Extract<StreamEvent, { type: "delta" }>>(e);
      setItems((prev) => prev.map((p) => (p.id === x.id && p.kind === "ai" ? { ...p, text: p.text + x.text } : p)));
    });
    es.addEventListener("remove", (e) => {
      const x = data<Extract<StreamEvent, { type: "remove" }>>(e);
      setItems((prev) => prev.filter((p) => p.id !== x.id));
    });
    es.addEventListener("busy", (e) => {
      const x = data<Extract<StreamEvent, { type: "busy" }>>(e);
      setBusy(x.busy);
      if (!x.busy) settled.current();
    });
    // Snapshot-after-subscribe: refresh once on (re)connect — events may have fired between the graph snapshot and subscribing.
    es.onopen = () => { setConnected(true); settled.current(); };
    es.onerror = () => setConnected(false);
    return () => es.close();
  }, [url, conversationId]);

  return { items, busy, connected };
}

const I = {
  Send: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3M3.5 7.5 8 3l4.5 4.5" /></svg>,
  Back: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M10 3 5 8l5 5" /></svg>,
  Clock: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M8 4.8V8l2.2 1.4" /></svg>,
  Fail: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="m6 6 4 4M10 6l-4 4" /></svg>,
  Alert: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" /><path d="M8 5.2V8.4M8 10.8v.01" /></svg>,
  Shield: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.5 3.5 4v3.7c0 2.7 1.9 4.6 4.5 5.8 2.6-1.2 4.5-3.1 4.5-5.8V4L8 2.5Z" /></svg>,
  Graph: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="4" cy="4" r="1.6" /><circle cx="12" cy="8" r="1.6" /><circle cx="4" cy="12" r="1.6" /><path d="M5.5 4.5l5 3M5.5 11.5l5-3" /></svg>,
  Terminal: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="2" /><path d="m5 6 2 2-2 2M9 10h2" /></svg>,
  Merge: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 3v6a3 3 0 0 0 3 3h5M4 3a1 1 0 1 1 0 2 1 1 0 0 1 0-2M11 10l2 2-2 2" /></svg>,
  Flag: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5v11M4 3h8l-2 3 2 3H4" /></svg>,
  Condition: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 13.8 8 8 13.8 2.2 8 8 2.2Z" /></svg>,
  Copy: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><rect x="5" y="5" width="9" height="9" rx="1.5" /><path d="M11 5V3.5A1.5 1.5 0 0 0 9.5 2h-6A1.5 1.5 0 0 0 2 3.5v6A1.5 1.5 0 0 0 3.5 11H5" /></svg>,
  Search: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.4" /><path d="m10.3 10.3 3.2 3.2" /></svg>,
  Down: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v9.5M4 9l4 3.5L12 9" /></svg>,
  Up: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 13V3.5M4 7l4-3.5L12 7" /></svg>,
  X: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>,
  List: () => <svg className="ic" viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 4h8M5.5 8h8M5.5 12h8M2.8 4h.01M2.8 8h.01M2.8 12h.01" /></svg>,
};

function KindIcon({ kind }: { kind: string }) {
  if (kind === "join") return <I.Merge />;
  if (kind === "milestone") return <I.Flag />;
  if (kind === "condition") return <I.Condition />;
  return <I.Graph />;
}

type PlainItem = Exclude<Block, StepsBlock | { kind: "action" | "raised" }>;

/** user / ai / sys lines. Reasoning and tool items are rendered by the timeline (Timeline.tsx). */
function ArchLine({ item, uploadUrl, skillNames = [] }: { item: PlainItem; uploadUrl: (id: string) => string; skillNames?: string[] }) {
  switch (item.kind) {
    case "user": {
      const parts = splitMentions(item.text, skillNames);
      return <div className={"msg user" + (item.queued ? " queued" : "")}>
      <div className="bubble">
        {item.images?.length ? <ChatImages images={item.images} uploadUrl={uploadUrl} /> : null}
        {parts ? parts.map((p, i) => p.skill
          ? <span key={i} className="mention-chip" title={`Skill: ${p.skill}`}>{p.text}</span>
          : <span key={i}>{p.text}</span>) : item.text}
      </div>
      {item.queued && <div className="qlabel"><I.Clock />Queued</div>}
    </div>;
    }
    case "ai": return <div className="msg ai"><Markdown text={stripPlanningBlock(item.text)} /></div>;
    case "sys": return <div className="msg sys">{item.text}</div>;
  }
}

/** The conversation: user bubbles, flat assistant text, and one collapsible timeline per run of tool/reasoning items. */
export function Conversation({ items, actions, raises, locals, uploadUrl, skillNames = [], visible = true }: {
  items: ArchItem[]; actions?: ArchitectAction[]; raises?: LiveInboxItem[]; locals: LocalMessage[]; uploadUrl: (id: string) => string; skillNames?: string[]; visible?: boolean;
}) {
  const blocks = useMemo(() => weaveActions(items, actions), [items, actions]);
  const markers = useMemo(() => raisedMarkers(raises), [raises]);
  const outline = useMemo(() => outlineEntries(blocks), [blocks]);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(-1);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const findInput = useRef<HTMLInputElement>(null);
  const outlineRef = useRef<HTMLDivElement>(null);
  const refs = useRef(new Map<number, HTMLDivElement>());
  const matches = useMemo(() => findMatches(blocks, query), [blocks, query]);
  const pos = matches.indexOf(active);

  const closeFind = () => { setFindOpen(false); setQuery(""); setActive(-1); };
  const jump = (index: number) => setActive(index);
  const onQuery = (q: string) => {
    setQuery(q);
    const m = findMatches(blocks, q);
    setActive(m.length ? m[0]! : -1);
  };
  const step = (dir: 1 | -1) => setActive(stepMatch(matches, active, dir));

  // Ctrl/Cmd+F opens find in the visible conversation, unless the user is typing or a modal is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f")) return;
      if (!visible) return;
      const el = document.activeElement;
      if (el instanceof HTMLElement && (el.isContentEditable || el.closest("input, textarea, select"))) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      // No blocks, no find bar: leave the browser's find alone in an empty conversation.
      if (!blocks.length) return;
      e.preventDefault();
      setFindOpen(true);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [visible, blocks.length]);

  // Find opens from the button or the shortcut: focus the input so Enter/Escape work right away.
  useEffect(() => {
    if (!findOpen) return;
    findInput.current?.focus();
    findInput.current?.select();
  }, [findOpen]);

  // Bring the current find match or outline target into view.
  useEffect(() => {
    if (active < 0) return;
    const el = refs.current.get(active);
    (el?.firstElementChild ?? el)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [active]);

  // The outline is a small popover: close it on any click outside.
  useEffect(() => {
    if (!outlineOpen) return;
    const onDown = (e: globalThis.MouseEvent) => { if (!outlineRef.current?.contains(e.target as Node)) setOutlineOpen(false); };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [outlineOpen]);

  return <>
    {blocks.length > 0 && (
      <div className="conv-tools">
        {outline.length > 0 && (
          <div className="conv-outline" ref={outlineRef}>
            <button type="button" className="iconbtn" aria-label="Conversation outline" title="Outline" aria-expanded={outlineOpen}
              onClick={() => setOutlineOpen((v) => !v)}><I.List /></button>
            {outlineOpen && (
              <ul className="conv-outline-list">
                {outline.map((e) => (
                  <li key={e.index}>
                    <button type="button" onClick={() => { jump(e.index); setOutlineOpen(false); }}>{e.label || "(empty message)"}</button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {findOpen ? (
          <div className="conv-find" role="search" onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); closeFind(); } }}>
            <input ref={findInput} value={query} onChange={(e) => onQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
              }}
              placeholder="Find in conversation" aria-label="Find in conversation" />
            <span className="cf-count" aria-live="polite">{query ? `${pos >= 0 ? pos + 1 : 0}/${matches.length}` : ""}</span>
            <button type="button" className="iconbtn" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!matches.length} onClick={() => step(-1)}><I.Up /></button>
            <button type="button" className="iconbtn" aria-label="Next match" title="Next (Enter)" disabled={!matches.length} onClick={() => step(1)}><I.Down /></button>
            <button type="button" className="iconbtn" aria-label="Close find" onClick={closeFind}><I.X /></button>
          </div>
        ) : (
          <button type="button" className="iconbtn" aria-label="Find in conversation" title="Find in conversation (Ctrl/Cmd+F)" onClick={() => setFindOpen(true)}><I.Search /></button>
        )}
      </div>
    )}
    {blocks.map((b, i) => (
      <div key={b.id} className="cb" ref={(el) => { if (el) refs.current.set(i, el); else refs.current.delete(i); }}
        data-find={matches.includes(i) ? (i === active ? "active" : "hit") : undefined}>
        {b.kind === "steps" ? <StepsGroup block={b} />
          : b.kind === "action" ? <ActionCard action={b.action} />
          : b.kind === "raised" ? <RaisedMarker block={b} />
          : <ArchLine item={b} uploadUrl={uploadUrl} skillNames={skillNames} />}
      </div>
    ))}
    {markers.map((m) => <RaisedMarker key={m.id} block={m} />)}
    {locals.map((l) => <ArchLine key={l.key} item={{ id: l.key, kind: "user", text: l.text, queued: true }} uploadUrl={uploadUrl} skillNames={skillNames} />)}
  </>;
}

/**
 * Autoscroll: follow new content only while the reader is near the bottom. Clicking inside a timeline
 * (expanding a step) stops following until the reader scrolls back down, so the page never jumps.
 */
function useStickyScroll(content: unknown, extra: unknown, resetKey: string, more?: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const onScroll = useCallback(() => {
    const c = ref.current;
    if (c) stick.current = c.scrollHeight - c.scrollTop - c.clientHeight < 80;
  }, []);
  const onClickCapture = useCallback((e: MouseEvent) => {
    if ((e.target as HTMLElement).closest(".tl")) stick.current = false;
  }, []);
  useEffect(() => { stick.current = true; }, [resetKey]);
  useLayoutEffect(() => {
    const c = ref.current;
    if (c && stick.current) c.scrollTop = c.scrollHeight;
  }, [content, extra, more]);
  const follow = useCallback(() => { stick.current = true; }, []);
  return { ref, onScroll, onClickCapture, follow };
}

/** An optimistic bubble for a message sent while the agent was busy. */
interface LocalMessage { key: string; text: string; /** ids of the user items that existed when it was sent */ seen: ReadonlySet<string> }
let localSeq = 0;

/**
 * Optimistic "Queued" bubbles. A local bubble is hidden as soon as a user item with the same text that was not
 * there when it was sent shows up in the stream (queued or already placed), so a message is never shown twice.
 */
function useLocalQueue(items: ArchItem[], resetKey: string) {
  const [locals, setLocals] = useState<LocalMessage[]>([]);
  useEffect(() => { setLocals([]); }, [resetKey]);
  const visible = useMemo(() => {
    const claimed = new Set<string>();
    return locals.filter((l) => {
      const hit = items.find((it) => it.kind === "user" && !l.seen.has(it.id) && !claimed.has(it.id) && it.text.trim() === l.text);
      if (hit) claimed.add(hit.id);
      return !hit;
    });
  }, [locals, items]);
  useEffect(() => { if (visible.length !== locals.length) setLocals(visible); }, [visible, locals]);
  const add = (text: string): string => {
    const key = `local-${++localSeq}`;
    const seen = new Set(items.filter((it) => it.kind === "user").map((it) => it.id));
    setLocals((cur) => [...cur, { key, text, seen }]);
    return key;
  };
  const remove = (key: string) => setLocals((cur) => cur.filter((l) => l.key !== key));
  return { visible, add, remove };
}

/**
 * One rounded card: auto-growing borderless textarea + round send button. Enter sends, Shift+Enter newline.
 * With `attachments` it also takes screenshots (attach button, paste, drop); `onSend` then gets the uploaded
 * ids and returns true (or resolves true) when the message went out, which clears the thumbnails.
 */
function Composer({ value, onChange, onSend, onDispatch, onSendAlt, placeholder, canSend, hint, ariaLabel, attachments = false, upload, blockedReason, attachTitle, leading, mentionSkills, sendTitle }: {
  value: string; onChange: (v: string) => void; onSend: (attachments: string[]) => boolean | void | Promise<boolean | void>;
  /** ⌘↵ path (New graph dispatch only); absent = ⌘↵ behaves as plain Enter. Wins over onSendAlt when both are set. */
  onDispatch?: (attachments: string[]) => boolean | void | Promise<boolean | void>;
  /** ⌘↵ path when there is no dispatch (node steer: the opposite of the selected Queue/Steer mode). */
  onSendAlt?: (attachments: string[]) => boolean | void | Promise<boolean | void>;
  placeholder: string; canSend: boolean; hint?: string;
  /** Accessible name for the textarea (a placeholder alone is not a label). */
  ariaLabel?: string;
  attachments?: boolean;
  upload?: (file: Blob) => Promise<{ id: string }>;
  /** Set when the selected model cannot read images. */
  blockedReason?: string | null;
  attachTitle?: string;
  /** Toolbar items after the attach button (the model picker). */
  leading?: ReactNode;
  /** Effective skills offered when the user types @ at a word start. */
  mentionSkills?: SkillSummary[];
  /** Send-button title override (e.g. why sending is blocked); defaults to the online/uploading/Send states. */
  sendTitle?: string;
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  const [query, setQuery] = useState<MentionQuery | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState("");
  const matches = useMemo(() => (query && mentionSkills ? filterMentions(mentionSkills, query.prefix) : []), [query, mentionSkills]);
  const popupOpen = !!query && matches.length > 0 && dismissed !== `${query.at}:${query.prefix}`;

  const refreshQuery = (text: string, caret: number) => {
    const q = mentionQueryAt(text, caret);
    setDismissed((cur) => (cur && q && `${q.at}:${q.prefix}` === cur ? cur : ""));
    setQuery(q);
    setActive(0);
  };
  const pickMention = (name: string) => {
    if (!query) return;
    const next = insertMention(value, query, name);
    onChange(next.text);
    setQuery(null); setDismissed("");
    requestAnimationFrame(() => { ta.current?.focus(); ta.current?.setSelectionRange(next.caret, next.caret); });
  };
  const onMentionKey = (e: ReactKeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (e.metaKey || e.ctrlKey) return false; // ⌘↵ dispatch/steer must win over mention insertion
    if (!popupOpen || !query) return false;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (i + (e.key === "ArrowDown" ? 1 : matches.length - 1)) % matches.length);
      return true;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      pickMention(matches[active]!.name);
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation(); // the mention popup owns Escape: never close the settings dialog or send
      setDismissed(`${query.at}:${query.prefix}`);
      setQuery(null);
      return true;
    }
    return false;
  };
  // Effective upload limits from Settings -> Run limits; the hook's defaults apply until they load (or on failure).
  const [runLimits, setRunLimits] = useState<{ maxAttachments?: number; maxBytes?: number }>({});
  useEffect(() => {
    if (!attachments) return;
    const ac = new AbortController();
    getSettings(ac.signal)
      .then((s) => setRunLimits({ maxAttachments: s.run?.maxAttachments, maxBytes: s.run?.uploadMaxBytes }))
      .catch(() => { /* keep the defaults; the server still enforces its settings */ });
    return () => ac.abort();
  }, [attachments]);
  const att = useAttachments({
    upload: upload ?? (() => Promise.reject(new Error("uploads are not available here"))),
    blockedReason: attachments ? blockedReason : "Attachments are not available here",
    ...runLimits,
  });
  const drop = useDropZone(att.addFiles);
  const { setMessage } = att;
  useEffect(() => { setMessage(""); }, [blockedReason, setMessage]);
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }, [value]);

  const online = useOnline();
  const [offlineNote, setOfflineNote] = useState(false);
  useEffect(() => { if (online) setOfflineNote(false); }, [online]);
  const go = canSend && online && !att.busy && !att.failed;
  const submittingRef = useRef(false);
  const submit = async (kind: "send" | "dispatch" | "alt" = "send") => {
    if (!online) { setOfflineNote(true); return; } // text stays in the box; nothing is sent or cleared
    if (!go || submittingRef.current) return;
    submittingRef.current = true;
    try {
      const r = await (kind === "dispatch" && onDispatch ? onDispatch : kind === "alt" && onSendAlt ? onSendAlt : onSend)(att.ready);
      if (r === true) att.clear();
    } finally { submittingRef.current = false; }
  };
  const hasShots = att.items.length > 0;
  return (
    <div className={"composer" + (attachments && drop.over ? " drag-over" : "") + (blockedReason ? " blocked" : "") + (hint ? " has-hint" : "")}
      {...(attachments ? drop.props : {})}>
      {attachments && <AttachmentStrip items={att.items} onRemove={att.remove} onRetry={att.retry} />}
      <div className="mention-wrap">
      <textarea ref={ta} rows={1} value={value} aria-label={ariaLabel}
        onChange={(e) => { setOfflineNote(false); onChange(e.target.value); refreshQuery(e.target.value, e.target.selectionStart ?? e.target.value.length); }}
        onClick={(e) => refreshQuery(value, e.currentTarget.selectionStart ?? value.length)}
        onKeyUp={(e) => { if (!["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key)) refreshQuery(value, e.currentTarget.selectionStart ?? value.length); }}
        onCompositionStart={() => { composingRef.current = true; }}
        onCompositionEnd={() => { composingRef.current = false; }}
        onKeyDown={(e) => {
          if (composingRef.current || e.nativeEvent.isComposing) return;
          if (onMentionKey(e)) return;
          // Esc blurs (draft kept in state/localStorage); a mention popup owns the first Esc above.
          if (e.key === "Escape") { e.preventDefault(); e.currentTarget.blur(); return; }
          if (e.key === "Enter" && !e.shiftKey && !e.repeat) {
            // Blocked send (no model / offline / uploading): never swallow Enter — the
            // newline inserts and the existing no-model/offline line explains why.
            if (!go) { if (!online) setOfflineNote(true); return; }
            // Dispatch/alt only when a plain send could go out right now (go). Dispatch (onDispatch)
            // wins; alt (onSendAlt) is the ⌘↵ opposite of the plain action when no dispatch is set.
            const mod = e.metaKey || e.ctrlKey;
            const dispatch = !!onDispatch && go && mod;
            const alt = !dispatch && !!onSendAlt && go && mod;
            e.preventDefault(); void submit(dispatch ? "dispatch" : alt ? "alt" : "send");
          }
        }}
        onPaste={attachments ? (e) => pasteImages(e, att.addFiles) : undefined}
        placeholder={hasShots && !value.trim() ? "Add a sentence about the screenshot" : placeholder} />
      {popupOpen && (
        <div className="mention-pop" role="listbox" aria-label="Skills">
          <div className="mention-head">Skills</div>
          <div className="mention-list">
            {matches.map((s, i) => (
              <button key={s.name} type="button" role="option" aria-selected={i === active}
                className={`mention-item${i === active ? " active" : ""}`}
                onMouseDown={(e) => e.preventDefault()} onClick={() => pickMention(s.name)}>
                <span className="mention-name">@{s.name}</span>
                <span className="mention-desc">{s.description || "No description"}</span>
                <span className={`pill${s.scope === "project" ? " ok" : ""}`}>{s.scope}</span>
              </button>
            ))}
          </div>
        </div>
      )}
      </div>
      {attachments && att.message && <div className="att-msg" role="alert">{att.message}</div>}
      {attachments && att.failed && (
        <div className="att-msg att-error" role="alert">
          {att.items.flatMap((i) => (i.status === "error" && i.error ? [i.error] : [])).join(" ")}
        </div>
      )}
      {offlineNote && <div className="att-msg" role="alert">You're offline — message not sent</div>}
      <div className="cbar">
        {attachments && <AttachButton onFiles={att.addFiles} disabled={!!blockedReason} title={blockedReason || attachTitle} />}
        {leading}
        <span className="chint">{hint ?? "Enter to send · Shift+Enter for newline"}</span>
        <button className="send" title={sendTitle ?? (!online ? "Offline" : att.busy ? "Uploading images…" : "Send")} aria-label="Send" disabled={!go} onClick={() => void submit()}><I.Send /></button>
      </div>
    </div>
  );
}

function Chip({ color, label, spin }: { color: string; label: string; spin?: boolean }) {
  return <span className="chip" style={{ "--c": color } as CSSProperties}>
    {spin ? <span className="spin sm" /> : <span className="cdot" />}{label}
  </span>;
}

/** A skill edit proposed by the Architect, with a line diff for updates and approve/reject actions. */
function SkillProposalCard({ proposal, busy, onDecide }: {
  proposal: SkillProposal; busy: boolean; onDecide: (approve: boolean) => Promise<void>;
}) {
  const diff = proposal.previous ? lineDiff(proposal.previous.content, proposal.skill.content) : null;
  return (
    <div className="card arch skill-proposal">
      <div className="chead"><I.Graph /><h4>Skill proposal: {proposal.skill.name}</h4></div>
      <div className="cbody">
        <span className="pill">{proposal.kind}</span> <span className="pill">{proposal.scope}</span>{" "}
        <span className="pill">{proposal.skill.default ? "default on every node" : "on demand"}</span>
      </div>
      {proposal.skill.description && <div className="cbody">{proposal.skill.description}</div>}
      <details className="fold">
        <summary>{diff ? "Changes" : "Instructions"}<span className="cmeta">{proposal.skill.name}</span></summary>
        {diff ? (
          <pre className="skill-diff"><code>{diff.map((l, i) => <span key={i} className={`dl-${l.op}`}>{l.op === "same" ? "  " : l.op === "add" ? "+ " : "- "}{l.text}{"\n"}</span>)}</code></pre>
        ) : <pre className="cmd"><code>{proposal.skill.content}</code></pre>}
      </details>
      {proposal.previous && <details className="fold"><summary>Previous instructions</summary>
        <pre className="cmd"><code>{proposal.previous.content}</code></pre></details>}
      <div className="cactions">
        <button className="primary sm" disabled={busy} onClick={() => void onDecide(true)}>Approve</button>
        <button className="sm" disabled={busy} onClick={() => void onDecide(false)}>Reject</button>
      </div>
    </div>
  );
}

export type PanelTab = "chat" | "node";

/** Next enabled tab index for Arrow/Home/End navigation; null for other keys. */
function nextTabIndex(key: string, current: number, enabled: boolean[]): number | null {
  if (!enabled.some(Boolean)) return null;
  const move = (d: number) => {
    let n = current;
    do { n = (n + d + enabled.length) % enabled.length; } while (!enabled[n]);
    return n;
  };
  if (key === "ArrowRight") return move(1);
  if (key === "ArrowLeft") return move(-1);
  if (key === "Home") return enabled.indexOf(true);
  if (key === "End") return enabled.lastIndexOf(true);
  return null;
}

/** Architect | Node tab bar above the right panel. Node stays disabled until a node is selected. */
export function PanelTabs({ tab, hasNode, onChange }: { tab: PanelTab; hasNode: boolean; onChange: (tab: PanelTab) => void }) {
  const tabs: { id: PanelTab; label: string; panelId: string; tabId: string; enabled: boolean }[] = [
    { id: "chat", label: "Architect", panelId: "panel-chat", tabId: "panel-tab-chat", enabled: true },
    { id: "node", label: "Node", panelId: "panel-node", tabId: "panel-tab-node", enabled: hasNode },
  ];
  const enabled = tabs.map((t) => t.enabled);
  const selected = Math.max(0, tabs.findIndex((t) => t.id === tab && t.enabled));
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const onKey = (e: ReactKeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = nextTabIndex(e.key, i, enabled);
    if (n === null) return;
    e.preventDefault();
    onChange(tabs[n]!.id);
    refs.current[n]?.focus();
  };
  return (
    <div className="panel-tabs" role="tablist" aria-label="Right panel">
      {tabs.map((t, i) => (
        <button key={t.id} ref={(el) => { refs.current[i] = el; }} type="button" role="tab" id={t.tabId}
          className="panel-tab" aria-selected={i === selected} aria-controls={t.panelId} disabled={!t.enabled}
          title={!t.enabled ? "Select a node on the canvas" : undefined}
          tabIndex={i === selected ? 0 : -1} onClick={() => onChange(t.id)} onKeyDown={(e) => onKey(e, i)}>{t.label}</button>
      ))}
    </div>
  );
}

/**
 * Architect chat. Props: `architectModel` is GraphData.architectModel (falls back to graph.defaultModel);
 * `onRefresh` is also called after the model was changed.
 */
export function ArchitectPanel({ client, graph, proposal, actions, raises, skillProposals = [], hasArchitect, architectModel, referencedNodes, onRemoveReferenced, onClearReferenced, onReview, onJumpToNode, onApprove, onDiscard, onRefresh, onOpenSettings, readOnly = false, graphKey, hidden = false, inProposed = false }: {
  client: ProjectApi;
  graph: Graph;
  proposal: Proposal | null;
  /** What the Architect did to the running graph (LiveRunState.actions), shown as cards in the timeline. */
  actions?: ArchitectAction[];
  /** Open raises the Architect is handling (inbox items with to: "architect"), shown as muted one-line markers. */
  raises?: LiveInboxItem[];
  /** Pending skill edits from the Architect (GraphData.skillProposals). */
  skillProposals?: SkillProposal[];
  hasArchitect: boolean;
  readOnly?: boolean;
  architectModel?: string;
  /** Nodes the user referenced from the canvas (shift/cmd-click); sent with the next message, then cleared. */
  referencedNodes?: { id: string; title: string }[];
  onRemoveReferenced?: (id: string) => void;
  onClearReferenced?: () => void;
  /** Show the canvas diff for the pending graph proposal. Absent when there is no proposal. */
  onReview?: () => void;
  /** Switch to Proposed mode and select/pan to a node (host-access warning jump). Absent = warnings only expand. */
  onJumpToNode?: (id: string) => void;
  onApprove: () => Promise<void>;
  onDiscard: () => Promise<void>;
  onRefresh: () => void;
  /** Open Settings (no-model state); absent = the no-model button does nothing. */
  onOpenSettings?: OpenSettings;
  /** `<projectId>/<graphName>` for draft persistence; falls back to the graph name. */
  graphKey?: string;
  /** Keep-mounted but invisible (the other top-level panel is showing). */
  hidden?: boolean;
  /** The canvas is already showing the proposed diff: the card's review button toggles back to current. */
  inProposed?: boolean;
}) {
  const { items, busy, connected } = useConversationStream(panelStreamUrl(hasArchitect ? client.architectStream(graph.name) : "", hidden), onRefresh);
  const archDraftKey = draftKey("architect", graphKey ?? graph.name);
  const [text, setText] = useState(() => lsDraftText(archDraftKey));
  usePersistDraftText(archDraftKey, text); // cleared by the empty text set on a successful send
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [showWarnings, setShowWarnings] = useState(false);
  // Two-step Discard arm (server discard is instant-delete; no restore endpoint, so arm instead of undo).
  const [discardArmed, setDiscardArmed] = useState(false);
  useEffect(() => { setDiscardArmed(false); }, [proposal?.graph.version, proposal?.createdAt]);
  useEffect(() => {
    if (!discardArmed) return;
    const t = setTimeout(() => setDiscardArmed(false), 3000);
    return () => clearTimeout(t);
  }, [discardArmed]);
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const { models, loading: modelsLoading, error: modelsError } = useModels();
  // A failed models fetch is not "no model": pickers disable with an error note instead of silently falling back.
  const noModel = !modelsLoading && !modelsError && models.length === 0 && hasArchitect;
  /** Effective skills for @mentions, loaded once per open panel; refreshed after a skill proposal is decided. */
  const [skillNames, setSkillNames] = useState<string[]>([]);
  const [mentionSkills, setMentionSkills] = useState<SkillSummary[]>([]);
  useEffect(() => {
    let dead = false;
    client.skills().then((skills) => {
      if (dead) return;
      setMentionSkills(skills);
      setSkillNames(skills.map((s) => s.name));
    }).catch(() => { /* @mentions simply stay unavailable */ });
    return () => { dead = true; };
  }, [client, graph.name]);
  const refreshSkills = useCallback(() => {
    client.skills().then((skills) => {
      setMentionSkills(skills);
      setSkillNames(skills.map((s) => s.name));
    }).catch(() => {});
  }, [client]);
  const decideSkill = async (proposal: SkillProposal, approve: boolean) => {
    if (readOnly) return;
    setActing(true); setNotice(""); setError("");
    try {
      if (approve) await client.approveSkillProposal(graph.name, proposal.id);
      else await client.rejectSkillProposal(graph.name, proposal.id);
      setNotice(approve ? `Skill "${proposal.skill.name}" saved.` : "Skill proposal discarded.");
      refreshSkills(); // an approved skill may now be mentionable
      onRefresh();
    } catch (e) { setError(errText(e)); }
    finally { setActing(false); }
  };
  const [picked, setPicked] = useState<string | null>(null);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState("");
  const queue = useLocalQueue(items, graph.name);
  const [sendMode, setSendMode] = useState<"queue" | "interrupt">("queue");
  const scroll = useStickyScroll(items, proposal ?? queue.visible, graph.name, actions?.length);
  useEffect(() => { setPicked(null); setModelError(""); }, [graph.name, architectModel]);
  const model = picked ?? (architectModel || graph.defaultModel || null);

  const changeModel = async (ref: string | null) => {
    if (readOnly || !ref || ref === model || modelBusy) return;
    setModelBusy(true); setModelError("");
    try { await client.setArchitectModel(graph.name, ref); setPicked(ref); onRefresh(); }
    catch (e) { setModelError(errText(e)); }
    finally { setModelBusy(false); }
  };

  const act = async (fn: () => Promise<void>, ok: string) => {
    if (readOnly) return;
    setActing(true); setNotice(""); setError("");
    try { await fn(); setNotice(ok); }
    catch (e) { setError(errText(e)); }
    finally { setActing(false); }
  };
  // Structured planning interview: the latest unanswered Architect message with a questions block.
  const openInterview = useMemo(() => latestOpenInterview(items), [items]);
  const [submittedInterview, setSubmittedInterview] = useState<string | null>(null);
  const showInterview = !readOnly && hasArchitect && openInterview && submittedInterview !== openInterview.itemId ? openInterview : null;
  const [showHistory, setShowHistory] = useState(false);
  const [history, setHistory] = useState<Proposal[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  useEffect(() => {
    if (!showHistory) return;
    let dead = false;
    setHistoryLoading(true); setHistoryError("");
    client.proposalHistory(graph.name)
      .then((h) => { if (!dead) setHistory(h); })
      .catch((e) => { if (!dead) setHistoryError(errText(e)); })
      .finally(() => { if (!dead) setHistoryLoading(false); });
    return () => { dead = true; };
  }, [client, graph.name, showHistory, proposal?.createdAt]);

  const send = async (ids: string[], mode: "queue" | "interrupt" = sendMode, override?: string): Promise<boolean> => {
    const t = (override ?? text).trim();
    if (readOnly || !t || sending) return false;
    if (!navigator.onLine) { setError("You're offline — message not sent"); return false; }
    if (noModel) { setError("no model configured: open Settings"); return false; }
    setSending(true); setError("");
    // Snapshot now, clear only on success (queued sends resolve 200 server-side too): a failed send
    // must keep its refs so a retry goes out with them. Clearing only the snapshot ids preserves any
    // refs added while the send is in flight.
    const nodes = referencedNodes?.length ? referencedNodes.map((n) => n.id) : undefined;
    // Busy + queue: the server queues it for the next turn; show it right away as a dimmed "Queued" bubble.
    // Interrupt bypasses the local queue: it goes to the server at once, whose inbox item shows in the stream.
    const key = busy && mode === "queue" ? queue.add(t) : null;
    if (key && override === undefined) setText("");
    scroll.follow();
    try {
      await client.architectMessage(graph.name, t, ids, nodes, mode === "interrupt" ? "interrupt" : undefined);
      if (nodes?.length) {
        if (onRemoveReferenced) for (const id of nodes) onRemoveReferenced(id);
        else onClearReferenced?.();
      }
      if (override === undefined) setText("");
      return true;
    }
    catch (e) {
      if (key) { queue.remove(key); if (override === undefined) setText((cur) => (cur.trim() ? cur : t)); }
      setError(errText(e));
      return false;
    }
    finally { setSending(false); }
  };

  const chip = !hasArchitect ? <Chip color="var(--muted)" label="No Architect" />
    : !connected ? <Chip color="var(--check)" label="reconnecting…" />
    : busy ? <Chip color="var(--running)" label="thinking" spin />
    : <Chip color="var(--done)" label="idle" />;
  const proposalDiff = proposal ? diffGraph(graph, proposal.graph) : null;
  // Counts live on this card line only (critic-17): +added nodes · changed · removed · edge changes.
  const edgeChangeCount = proposalDiff ? proposalDiff.edges.filter((e) => e.status !== "unchanged").length : 0;
  const countParts: string[] = [];
  if (proposalDiff) {
    if (proposalDiff.counts.added) countParts.push(`+${proposalDiff.counts.added} node${proposalDiff.counts.added === 1 ? "" : "s"}`);
    if (proposalDiff.counts.changed) countParts.push(`${proposalDiff.counts.changed} changed`);
    if (proposalDiff.counts.removed) countParts.push(`−${proposalDiff.counts.removed} removed`);
    if (edgeChangeCount) countParts.push(`${edgeChangeCount} edge${edgeChangeCount === 1 ? "" : "s"} changed`);
  }
  const proposalCounts = countParts.length ? countParts.join(" · ") : "No structural changes.";
  const warningFlags = proposalDiff ? graphAccessFlags(proposalDiff).filter((f) => f.severity === "warning") : [];
  const accessWarnings = warningFlags.length;
  // Server validation errors arrive as "header:\n- one\n- two": render each bullet as its own list line.
  const errorLines = (e: string): string[] => (e.includes("\n- ") ? e.split(/\n- /).map((s) => s.trim()).filter(Boolean) : [e]);
  const toggleWarnings = () => { setShowWarnings((v) => !v); if (!inProposed) onReview?.(); };
  // Service flags are graph-wide (id "service:<kind>"), not a node: toggle the warning list instead of selecting "service".
  const flagNodeId = (f: AccessFlag) => f.kind === "service" ? null : f.id.split(":")[0]!;
  const jumpToWarning = (f: AccessFlag) => {
    const id = flagNodeId(f);
    if (id && onJumpToNode) onJumpToNode(id); else toggleWarnings();
  };

  return (
    <aside className="panel" id="panel-chat" role="tabpanel" aria-labelledby="panel-tab-chat" hidden={hidden} aria-hidden={hidden || undefined} style={hidden ? { display: "none" } : undefined}>
      <div className="ph">
        <div className="phrow">
          <h2><span className="hico"><I.Graph /></span>Architect</h2>
          {chip}
        </div>
        {!proposal && graph.nodes.length > 0 && <div className="meta">{graph.nodes.length} nodes</div>}
        {hasArchitect && <button type="button" className="sm" aria-expanded={showHistory} onClick={() => setShowHistory((v) => !v)}>{showHistory ? "Hide proposal history" : "Proposal history"}</button>}
      </div>
      <div className="convo" ref={scroll.ref} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture}>
        <div className="col">
          {items.length === 0 && !actions?.length && queue.visible.length === 0 && <div className="msg sys">{readOnly ? "No Architect history." : busy ? "The Architect is reading the project…" : "Send a message to plan your graph."}</div>}
          <Conversation items={items} actions={actions} raises={raises} locals={queue.visible} uploadUrl={client.uploadUrl} skillNames={skillNames} visible={!hidden} />
          {showInterview && <PlanningInterviewForm interview={showInterview.interview} busy={sending}
            onSubmit={async (formatted) => {
              const ok = await send([], sendMode, formatted);
              if (ok) setSubmittedInterview(showInterview.itemId);
              return ok;
            }} />}
          {skillProposals.map((p) => <SkillProposalCard key={p.id} proposal={p} busy={acting || readOnly}
            onDecide={(approve) => decideSkill(p, approve)} />)}
          {proposal && (
            <div className="card arch">
              <PlanDiagram graph={proposal.graph} />
              <div className="chead"><I.Graph /><h4>Proposal v{proposal.graph.version} — {proposalCounts}</h4></div>
              {accessWarnings > 0 && <>
                <button type="button" className="pdiff-card-note" style={{ color: "var(--attention)", background: "none", border: "none", padding: 0, cursor: "pointer", font: "inherit", textAlign: "left" }} title="Show host-access warnings" aria-expanded={showWarnings} onClick={() => jumpToWarning(warningFlags[0]!)}>⚠ {accessWarnings} host-access warning{accessWarnings === 1 ? "" : "s"} — review before applying</button>
                {showWarnings && <ul className="pdiff-card-warnings">{warningFlags.map((f) => {
                  const nodeId = flagNodeId(f);
                  const nodeTitle = nodeId ? proposal.graph.nodes.find((n) => n.id === nodeId)?.title ?? nodeId : "Graph services";
                  return <li key={f.id}><button type="button" className="pdiff-card-note" style={{ background: "none", border: "none", padding: 0, cursor: "pointer", font: "inherit", textAlign: "left" }} onClick={() => jumpToWarning(f)}>{nodeTitle}: {f.text} — {f.detail}</button></li>;
                })}</ul>}
              </>}
              <div className="cactions">
                {onReview && <button className="sm" onClick={onReview}>{inProposed ? "Back to current graph" : "Review changes"}</button>}
                <button className="primary sm" disabled={acting || readOnly} onClick={() => void act(onApprove, "Proposal applied — review git diff and commit it yourself.")}>Apply</button>
                <button className="sm" disabled={acting || readOnly} onClick={() => {
                  if (!discardArmed) { setDiscardArmed(true); return; }
                  setDiscardArmed(false); void act(onDiscard, "Proposal discarded.");
                }}>{discardArmed ? "Click again to discard" : "Discard"}</button>
              </div>
            </div>
          )}
          {showHistory && <ProposalHistory history={history} loading={historyLoading} error={historyError} />}
          {notice && <div className="msg sys">{notice}</div>}
          {error && noModel && isNoModelError(error)
            ? <NoModelError onOpenSettings={onOpenSettings} />
            : <Errors errors={error ? errorLines(error) : []} />}
        </div>
      </div>
      {!readOnly && <div className="dock"><div className="col">
        {modelError && <div className="phmodel-err" role="alert">{modelError}</div>}
        {modelsError && <div className="phmodel-err" role="alert">Couldn't load models: {humanError(modelsError)}</div>}
        {!!referencedNodes?.length && (
          <div className="att-strip ref-strip" aria-label="Referenced nodes">
            {referencedNodes.map((n) => (
              <span key={n.id} className="pill ref-chip" title={n.title}>
                <span className="ref-title">{n.title}</span>
                <button type="button" className="ref-x" title="Remove reference" aria-label={`Remove reference to ${n.title}`}
                  onClick={() => onRemoveReferenced?.(n.id)}>×</button>
              </span>
            ))}
          </div>
        )}
        {noModel ? <div className="no-model-line" role="note">No model connected. Add one in Settings → Models.{" "}
            <button type="button" className="sm primary" onClick={(e) => onOpenSettings?.("models", e.currentTarget)}>Add a model in Settings</button>
          </div>
          : <Composer value={text} onChange={setText}
            onSend={(ids) => send(ids, sendMode)}
            onSendAlt={(ids) => send(ids, sendMode === "queue" ? "interrupt" : "queue")}
            canSend={hasArchitect && !sending && !!text.trim()}
            leading={<>
              <ModelPicker compact value={model} models={models} onChange={(r) => void changeModel(r)}
                onAddModel={(invoker) => onOpenSettings?.("models", invoker)}
                disabled={!hasArchitect || busy || sending || modelBusy || !!modelsError} label="Architect model" placeholder="No model" />
              <button type="button" className="sm" aria-pressed={sendMode === "interrupt"} disabled={!busy}
                title={busy ? (sendMode === "queue" ? "Queue" : "Steer") : "Nothing is running"}
                onClick={() => setSendMode((m) => (m === "queue" ? "interrupt" : "queue"))}>{sendMode === "queue" ? "Queue" : "Steer"}</button>
            </>}
            ariaLabel="Message the Architect"
            placeholder="Talk to the Architect: ask why, request changes, re-plan…"
            hint={busy
              ? (sendMode === "interrupt" ? "Enter to interrupt now"
                : "Enter to queue - it is sent when the agent is free")
              : "Enter to send"}
            mentionSkills={mentionSkills}
            attachments upload={client.uploadImage} blockedReason={visionBlock(models, model)}
            attachTitle="Attach screenshots (saved with the graph so the nodes can look at them)" />}
      </div></div>}
    </aside>
  );
}

/**
 * Right-hand panel for a graph that does not exist yet. Sends the goal (POST /graphs, name generated by the
 * server) and calls `onCreated(name)` on success; the parent then opens the real graph.
 */
/** Fixed template cards; any other library templates are appended. Descriptions fall back to these. */
const TEMPLATE_CARDS: Array<{ value: string; title: string; fallback: string }> = [
  { value: "", title: "Blank", fallback: "Start from your goal alone. The Architect designs the graph." },
  { value: "fork-join", title: "Fork and join", fallback: "Best when the work splits in two — e.g. API + screen built side by side, then combined." },
  { value: "linear-handoff", title: "Linear handoff", fallback: "Best for a simple sequence — e.g. outline → write → review, each step using the last one's output." },
];
const NO_MODEL_REASON = "Connect a model to send — your goal stays here.";

export function NewGraphPanel({ client, onCreated, onCreatedAndDraft, onOpenSettings, onConnectModel, hasAnyGraph = true, full = false, initialTemplate = null }: {
  client: ProjectApi; onCreated: (name: string) => void;
  /** Background dispatch (⌘↵): same create, then the parent opens a fresh draft instead of the graph. Absent = no dispatch. */
  onCreatedAndDraft?: (name: string) => void;
  /** Open Settings (no-model state); absent = the no-model buttons do nothing. */
  onOpenSettings?: OpenSettings;
  /** Open the first-run connect-a-model sheet (no-model preflight); falls back to Settings → Models. */
  onConnectModel?: (invoker: HTMLElement | null) => void;
  /** False on first run (no graphs anywhere): the composer hint drops its dispatch clause. */
  hasAnyGraph?: boolean;
  /** Draft view: fill the main area instead of sitting beside a canvas. */
  full?: boolean;
  /** Template preselected by the Library ("Use template"); the panel remounts per draft, so mount-time is enough. */
  initialTemplate?: string | null;
}) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [choice, setChoice] = useState<string | null>(null);
  const [initial, setInitial] = useState<string | null>(null);
  /** Library templates for the picker's "" = "No template" default. */
  const [templates, setTemplates] = useState<LibrarySummary[]>([]);
  const [template, setTemplate] = useState(initialTemplate ?? "");
  const [templatesFailed, setTemplatesFailed] = useState(false);
  const { models, loading: modelsLoading, error: modelsError } = useModels();
  const noModel = !modelsLoading && !modelsError && models.length === 0;
  const convo = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLElement>(null);
  // Phone: focus the goal box on open (keyboard up, ready to type); desktop keeps focus put.
  useEffect(() => {
    if (window.matchMedia("(max-width: 759px)").matches)
      rootRef.current?.querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe your goal"]')?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    const ac = new AbortController();
    getSettings(ac.signal)
      .then((s) => setInitial(s.architectModel ?? s.effective.architectModel ?? null))
      .catch(() => { /* the server resolves the default itself */ });
    return () => ac.abort();
  }, []);
  useEffect(() => { const c = convo.current; if (c) c.scrollTop = c.scrollHeight; }, [pending, error]);
  // Templates ride the project-bound client (no projectId prop here); a failed load only drops
  // the picker to freeform — creation still works. `client` changes with the project.
  useEffect(() => {
    let dead = false;
    setTemplates([]); setTemplate(initialTemplate ?? ""); setTemplatesFailed(false);
    client.listTemplates().then(({ items }) => { if (!dead) setTemplates(items); })
      .catch(() => { if (!dead) setTemplatesFailed(true); });
    return () => { dead = true; };
  }, [client]);
  const creating = pending !== null;
  const model = choice ?? initial;
  // Generation token: bumped on unmount and on client (project) change, so a create that
  // resolves after the user navigated away cannot startDraft/open via a stale closure.
  const genRef = useRef(0);
  useEffect(() => { genRef.current++; return () => { genRef.current++; }; }, [client]);

  const send = async (ids: string[], dispatch = false): Promise<boolean> => {
    const goal = text.trim();
    if (!goal || creating) return false;
    if (!navigator.onLine) { setError("You're offline — message not sent"); return false; }
    // Preflight blocks sending before this point (canSend); never POST, and no post-fail error for no-model.
    if (noModel) return false;
    const gen = genRef.current;
    setPending(goal); setText(""); setError("");
    try {
      const created = await client.createGraph(goal, { ...(choice ? { model: choice } : {}), ...(template ? { template } : {}), ...(ids.length ? { attachments: ids } : {}) });
      const stale = gen !== genRef.current;
      if (dispatch && onCreatedAndDraft) {
        // Dispatch: only start the fresh draft while still current; a stale dispatch
        // falls back to onCreated, which refreshes the graph list (and opens the graph).
        if (!stale) onCreatedAndDraft(created.name);
        else onCreated(created.name);
      } else if (!stale) onCreated(created.name);
      return true;
    } catch (e) {
      if (gen === genRef.current) {
        setPending(null); setText(goal);
        setError(humanError(e));
      }
      return false;
    }
  };

  return (
    <aside ref={rootRef} className={"panel" + (full ? " full" : "")}>
      <div className="ph">
        <div className="phrow">
          <h2><span className="hico"><I.Graph /></span>New graph</h2>
          {creating ? <Chip color="var(--running)" label="naming & starting…" spin />
            : noModel ? <><Chip color="var(--attention)" label="No model connected" />
                <button type="button" className="sm primary" onClick={(e) => onConnectModel ? onConnectModel(e.currentTarget) : onOpenSettings?.("models", e.currentTarget)}>Connect a model</button></>
            : <Chip color="var(--done)" label="ready" />}
        </div>
      </div>
      <div className="convo" ref={convo}>
        <div className="col">
          {pending === null
            ? <div className="empty-new">
                <span className="hico"><I.Graph /></span>
                <h3>What do you want to build?</h3>
                <p>Describe the goal and the Architect will plan it.</p>
              </div>
            : <div className="msg user"><div className="bubble">{pending}</div></div>}
          <Errors errors={error ? [error] : []} />
        </div>
      </div>
      <div className="dock"><div className="col">
        <div className="tpl-cards" role="radiogroup" aria-label="Template">
          {[...TEMPLATE_CARDS,
            ...templates.filter((t) => !TEMPLATE_CARDS.some((c) => c.value === t.name))
              .map((t) => ({ value: t.name, title: t.title, fallback: "Starts from this shape; the Architect adapts it to your goal." }))]
            .map((card) => (
              <label key={card.value || "blank"} className="tpl-card">
                <input type="radio" name="new-graph-template" className="sr-only" value={card.value}
                  checked={template === card.value} disabled={creating}
                  onChange={() => setTemplate(card.value)} />
                <span className="tpl-title">{card.title}</span>
                <span className="tpl-desc">{templates.find((t) => t.name === card.value)?.description || card.fallback}</span>
              </label>
            ))}
        </div>
        {templatesFailed && <div className="phmodel-err">Couldn't load templates — freeform creation still works.</div>}
        {modelsError && <div className="phmodel-err" role="alert">Couldn't load models: {humanError(modelsError)}</div>}
        {noModel && <div className="no-model-line" role="note">{NO_MODEL_REASON}{" "}
          <button type="button" className="sm primary"
            onClick={(e) => onConnectModel ? onConnectModel(e.currentTarget) : onOpenSettings?.("models", e.currentTarget)}>Connect a model</button>
        </div>}
        <Composer value={text} onChange={setText} onSend={send} canSend={!creating && !noModel && !!text.trim()}
          sendTitle={noModel ? NO_MODEL_REASON : undefined}
          onDispatch={onCreatedAndDraft ? (ids) => send(ids, true) : undefined}
          hint={!hasAnyGraph ? "Enter to send"
            : onCreatedAndDraft ? "Enter to send · Shift+Enter for newline" : undefined}
          ariaLabel="Describe your goal"
          placeholder="Describe your goal…"
          leading={<ModelPicker compact value={model} models={models} onChange={(r) => setChoice(r)}
            onAddModel={(invoker) => onOpenSettings?.("models", invoker)}
            disabled={creating || !!modelsError} label="Architect model" placeholder="Default model" />}
          attachments upload={client.uploadImage} blockedReason={visionBlock(models, model)}
          attachTitle="Attach screenshots (saved with the graph so the nodes can look at them)" />
      </div></div>
    </aside>
  );
}



/** True while the browser tab is visible; stops container polling when hidden. */
function usePageVisible(): boolean {
  const [visible, setVisible] = useState(() => typeof document === "undefined" || !document.hidden);
  useEffect(() => {
    const update = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", update);
    return () => document.removeEventListener("visibilitychange", update);
  }, []);
  return visible;
}

/** A clock ticking once per second while a node waits for an automatic resume. */
function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [active]);
  return now;
}

/** Amber notice above the steering composer while the node reconnects to the model. */
function ResumeNotice({ live, providerCooldowns }: { live: LiveNode; providerCooldowns?: Record<string, string> }) {
  const cooldownUntil = live.model ? providerCooldowns?.[live.model] : undefined;
  const now = useNow(!!live.resumeAt || (!!cooldownUntil && Date.parse(cooldownUntil) > Date.now()));
  const text = resumeNotice(live, now, providerCooldowns);
  if (!text) return null;
  const lines = providerCooldownLines(providerCooldowns, now);
  return <div className="card attn resume">
    <div className="chead"><I.Alert /><h4>{live.quotaParked ? "Waiting for provider quota" : "Reconnecting to the model"}</h4></div>
    <div className="cbody">{text}{lines.length ? <><br />{lines.join(" · ")}</> : null}</div>
  </div>;
}

const isLegacyCommand = (n: GraphNode): boolean => (nodeKind(n) as string) === "command";

/** Legacy graphs only: the card of a removed command node, shown read-only. */
function LegacyTaskDetails({ node, live }: { node: GraphNode; live: LiveNode | null }) {
  const exit = live?.exitCode;
  const tail = outputTail(live?.summary);
  return <div className="card cmd-result">
    <div className="chead"><I.Terminal /><h4>Command</h4>
      {exit !== undefined && <span className="cmeta" title={exit === 0 ? "exit status" : "command failed"}>exit {exit}</span>}
      {exit === undefined && live?.status === "failed" && <span className="cmeta">failed</span>}
    </div>
    <pre className="cmd"><code>{(node as { command?: string }).command}</code></pre>
    {tail ? <pre className="cmd output" title="Output tail"><code>{tail}</code></pre>
      : <div className="cbody output-empty">No output.</div>}
  </div>;
}

/** Join outcome: picked branch, merged branches and conflict list (including empty lists). */
function JoinResult({ node, live }: { node: GraphNode; live: LiveNode | null }) {
  const picked = node.join?.mode === "pick-one" ? live?.picked || "none" : "";
  const merged = live?.mergedBranches?.length ? live.mergedBranches.join(", ") : "none";
  const conflicts = live?.conflicts?.length ? live.conflicts.join(", ") : "none";
  return <div className="card kind-result">
    <div className="chead"><I.Merge /><h4>Join</h4><span className="cmeta">{joinModeLabel(node)}</span></div>
    {picked && <div className="cbody"><b>{pickByLabel(node) === "you pick" ? "You picked:" : "Picked:"}</b> <code>{picked}</code></div>}
    <div className="cbody"><b>Merged:</b> <code>{merged}</code></div>
    <div className="cbody"><b>Conflicts:</b> <code>{conflicts}</code></div>
    {live?.summary && <div className="cbody"><Markdown text={live.summary} /></div>}
  </div>;
}

/** Condition spec and outcome: routes, their criteria, and the chosen route with its reason. */
function ConditionResult({ node, live }: { node: GraphNode; live: (LiveNode & LiveConditionFields) | null }) {
  const routes = node.condition?.routes ?? [];
  const def = node.condition?.default;
  const choice = conditionChoice(live);
  return <div className="card kind-result condition-result">
    <div className="chead"><I.Condition /><h4>Condition agent</h4>
      {live?.route && <span className="cmeta">route: {live.route}</span>}
    </div>
    <div className="cbody routes-label">{conditionRoutesLabel(node, true)}</div>
    <ul className="routes">
      {routes.map((r) => {
        // Legacy graphs may still carry exitCodes / match: show them read-only.
        const old = r as { exitCodes?: number[]; match?: string };
        const criteria = [
          ...(old.exitCodes?.length ? [`exit ${old.exitCodes.join(", ")}`] : []),
          ...(old.match !== undefined ? [`match /${old.match}/`] : []),
        ];
        return <li key={r.name} className={r.name === live?.route ? "chosen" : ""}>
          <code>{r.name}</code>{r.name === def && <span className="pill">default</span>}
          {!!criteria.length && <span className="route-criteria">{criteria.join(" · ")}</span>}
          {r.description && <div className="route-desc">{r.description}</div>}
        </li>;
      })}
    </ul>
    {choice
      ? <div className="cbody chosen-why"><b>Chosen:</b> <code>{choice.route}</code>
          {choice.reason && <div className="why"><Markdown text={choice.reason} /></div>}</div>
      : <div className="cbody">No route chosen yet.</div>}
  </div>;
}

/** Short note on a node whose route was not taken. */
function SkippedNote() {
  return <div className="card skipped-note">
    <div className="chead"><I.Condition /><h4>Skipped</h4></div>
    <div className="cbody">This node was skipped because its route was not taken. It produced no output.</div>
  </div>;
}

/** Milestone outcome and review summary. */
function MilestoneResult({ live }: { live: LiveNode | null }) {
  return <div className="card kind-result">
    <div className="chead"><I.Flag /><h4>Graph review</h4></div>
    {live?.summary && <div className="cbody"><Markdown text={live.summary} /></div>}
  </div>;
}

/**
 * Live per-lane diff (committed + uncommitted tracked changes vs the lane's parent branch).
 * Fetches on mount/Refresh and polls every 4 s while the node runs.
 * Keyed by graph+node by the caller, so state resets (and any poll cleans up) on node change.
 * Renders through Timeline's DiffView: unified-diff header lines are space-prefixed so it
 * shows them as context instead of slicing a meaningful first character.
 */
function LaneDiffCard({ client, graph, node, running }: {
  client: ProjectApi; graph: string; node: GraphNode; running: boolean;
}) {
  const [data, setData] = useState<{ diff: string; truncated: boolean; ref: string } | null>(null);
  const [error, setError] = useState("");
  /** 404 = no lane yet: an empty state, not a red error. */
  const [noLane, setNoLane] = useState(false);
  const [loading, setLoading] = useState(false);
  // Per-load controller: each load aborts the previous in-flight one (poll tick, refresh,
  // unmount or node change) so a slow stale response can never land after a fresher one.
  const ctlRef = useRef<AbortController | null>(null);
  const load = useCallback(async () => {
    ctlRef.current?.abort();
    const ctl = new AbortController();
    ctlRef.current = ctl;
    setLoading(true);
    try {
      const next = await client.nodeDiff(graph, node.id, ctl.signal);
      if (ctl.signal.aborted) return;
      setData(next); setError(""); setNoLane(false);
    } catch (e) {
      if (ctl.signal.aborted) return;
      if (e instanceof ApiError && e.status === 404) { setNoLane(true); setError(""); }
      else { setNoLane(false); setError(errText(e)); }
    } finally { if (!ctl.signal.aborted) setLoading(false); }
  }, [client, graph, node.id]);
  useEffect(() => () => ctlRef.current?.abort(), []);
  useEffect(() => {
    void load();
    if (!running) return () => ctlRef.current?.abort();
    const timer = window.setInterval(() => void load(), 4000);
    return () => { window.clearInterval(timer); ctlRef.current?.abort(); };
  }, [running, load]);
  const archDiff = useMemo(() => {
    if (!data?.diff) return null;
    const lines = data.diff.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    let added = 0;
    let removed = 0;
    const mapped = lines.map((l) => {
      if (/^(diff --git |index |--- |\+\+\+ |@@|Binary |new file mode|deleted file mode|old mode |new mode |similarity |rename |\\)/.test(l)) return " " + l;
      if (l.startsWith("+")) added++;
      else if (l.startsWith("-")) removed++;
      return l;
    });
    return { path: node.id, added, removed, lines: mapped, ...(data.truncated ? { truncated: true } : {}) };
  }, [data, node.id]);
  return (
    <div className="card">
      <div className="chead"><I.Graph /><h4>Lane changes</h4>
        {(data || running) && <span className="cmeta" title={data ? `Parent branch: ${data.ref}` : undefined}>{data ? `vs ${data.ref}` : ""}{running ? " · live" : ""}</span>}
        <button className="sm" disabled={loading} onClick={() => void load()}>{loading && <span className="spin sm" />}Refresh</button>
      </div>
      <div className="cbody">
        {loading && !data && !noLane && "Loading diff…"}
        {noLane && "No changes yet — the diff appears after this node runs."}
        {error && <Errors errors={[error]} />}
        {!error && !noLane && data && !data.diff.trim() && <>No changes vs <code>{data.ref}</code>.</>}
        {data && data.diff.trim() && archDiff && <DiffView diff={archDiff} />}
      </div>
    </div>
  );
}

/** NodePanel deep tabs: the ONLY tab set, in every state. Run is the conversation (+ container disclosure); Output holds Preview/Changes. */
type NodePanelTab = "run" | "output";
const NODE_TABS: { id: NodePanelTab; label: string }[] = [
  { id: "run", label: "Run" },
  { id: "output", label: "Output" },
];

/**
 * Node chat. The header shows the node's model: editable (auto = graph default) for waiting/failed nodes,
 * read-only (node.model ?? graph.defaultModel) otherwise. A change calls client.setNodeModel, then `onAction`.
 */
export function NodePanel({ client, graph, node, status, live, graphPr, providerCooldowns, inbox, onAction, onBack, onDismissToCanvas, onAnnounce, onRunGraph, onOpenSettings, readOnly = false, graphRunning, graphKey, hidden = false }: {
  client: ProjectApi;
  graph: Graph; node: GraphNode; status: RunNodeStatus; live: (LiveNode & LiveConditionFields) | null;
  readOnly?: boolean;
  /** The whole graph is running: hide Edit (an already-open editor still relies on the server 409 backstop). */
  graphRunning?: boolean;
  graphPr?: GraphPrInfo;
  /** Active per-provider quota cooldown ends (ISO), keyed by model ref. */
  providerCooldowns?: Record<string, string>;
  inbox: LiveInboxItem[]; onAction: () => void; onBack: () => void;
  /** Phone sheet swipe-down target (back to the canvas); absent falls back to onBack. */
  onDismissToCanvas?: () => void;
  /** Announce via the App polite live region (e.g. "Saved" after the editor saves). */
  onAnnounce?: (msg: string) => void;
  /** Run this graph (pre-run empty state CTA); absent = no button there. */
  onRunGraph?: () => void;
  /** Open Settings (model-picker empty state); absent = no button there. */
  onOpenSettings?: OpenSettings;
  /** `<projectId>/<graphName>` for draft persistence; falls back to the graph name. */
  graphKey?: string;
  /** Keep-mounted but invisible (the other top-level panel is showing). */
  hidden?: boolean;
}) {
  const draftGk = graphKey ?? graph.name;
  const answerDraftKey = draftKey("answer", draftGk, node.id);
  const steerDraftKey = draftKey("steer", draftGk, node.id);
  const [answer, setAnswer] = useState(() => lsDraftText(answerDraftKey));
  usePersistDraftText(answerDraftKey, answer); // cleared by the empty text on a successful answer
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const { models, loading: modelsLoading, error: modelsError } = useModels();
  // Same no-model source as the header Run guard (cached models list, once loaded without error).
  const noModel = !modelsLoading && !modelsError && models.length === 0;
  const [retryBlocked, setRetryBlocked] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState("");
  const isCondition = nodeKind(node) === "condition";
  const kind = nodeKind(node);
  const usage = usageLabel(live);
  const legacyCommand = readOnly && isLegacyCommand(node);
  const legacyTimeout = readOnly ? (node as { timeoutSec?: number }).timeoutSec : undefined;
  const hasSession = !!live?.conversationId;
  const stream = useConversationStream(panelStreamUrl(hasSession ? client.nodeStream(graph.name, node.id) : "", hidden), onAction, live?.conversationId);
  const sessionKey = `${node.id}:${live?.conversationId ?? ""}`;
  const queue = useLocalQueue(stream.items, sessionKey);
  const scroll = useStickyScroll(stream.items, queue.visible, sessionKey);
  const [steer, setSteer] = useState(() => lsDraftText(steerDraftKey));
  usePersistDraftText(steerDraftKey, steer); // cleared by the empty text on a successful steer
  const [steerMode, setSteerMode] = useState<"queue" | "interrupt">("queue");
  const [steering, setSteering] = useState(false);
  const [editing, setEditing] = useState(false);
  const [rewindArm, setRewindArm] = useState(false);
  const [stopArm, setStopArm] = useState(false);
  const [skipArm, setSkipArm] = useState(false);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [nodeTab, setNodeTab] = useState<NodePanelTab>("run");
  const [outputSeg, setOutputSeg] = useState<"preview" | "changes">("preview");
  const [containerOpen, setContainerOpen] = useState(false);
  useEffect(() => { setEditing(false); setRewindArm(false); setStopArm(false); setSkipArm(false); setDeleteArmed(false); setRetryBlocked(false); setNodeTab("run"); setOutputSeg("preview"); setContainerOpen(false); }, [node.id]);
  const panelRef = useRef<HTMLElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const deepTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  /** Return focus to the panel heading when the self-replacing editor unmounts (save/cancel). */
  const focusHeading = () => requestAnimationFrame(() => headingRef.current?.focus());
  // Phone sheet: swipe down on the handle/header (>80px) dismisses to the canvas.
  const sheetY = useRef<number | null>(null);
  const sheetStart = (e: ReactTouchEvent) => { sheetY.current = e.touches[0]?.clientY ?? null; };
  const sheetEnd = (e: ReactTouchEvent) => {
    const y = e.changedTouches[0]?.clientY;
    if (sheetY.current !== null && y !== undefined && y - sheetY.current > 80) (onDismissToCanvas ?? onBack)();
    sheetY.current = null;
  };
  // Opening the editor replaces the Edit button: move focus into its first field (Title).
  // Seam: GraphNodeEditor owns the field order; Panels only lands focus after it mounts.
  useEffect(() => {
    if (!editing) return;
    const raf = requestAnimationFrame(() => {
      const el = panelRef.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(".node-edit input, .node-edit textarea, .node-edit select");
      el?.focus();
      el?.select?.(); // tap-title path: land with the title text selected, ready to retype
    });
    return () => cancelAnimationFrame(raf);
  }, [editing]);
  // Ctrl/⌘S saves the node editor. GraphNodeEditor exposes no save ref/callback, so
  // trigger its primary foot button (Save = validate+preview, Confirm save = PUT) via the DOM.
  useEffect(() => {
    if (!editing || hidden) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "s") return;
      e.preventDefault();
      panelRef.current?.querySelector<HTMLButtonElement>(".node-edit-foot button.primary:not(:disabled)")?.click();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, hidden]);
  useEffect(() => {
    if (!rewindArm) return;
    const t = window.setTimeout(() => setRewindArm(false), 3000);
    return () => window.clearTimeout(t);
  }, [rewindArm]);
  useEffect(() => {
    if (!deleteArmed) return;
    const t = window.setTimeout(() => setDeleteArmed(false), 3000);
    return () => window.clearTimeout(t);
  }, [deleteArmed]);
  useEffect(() => {
    if (!stopArm && !skipArm) return;
    const t = window.setTimeout(() => { setStopArm(false); setSkipArm(false); }, 3000);
    return () => window.clearTimeout(t);
  }, [stopArm, skipArm]);
  const runLocked = status === "running" || live?.status === "running";
  const canEdit = !readOnly && !legacyCommand && !runLocked && !graphRunning;
  const pageVisible = usePageVisible();
  // A new conversation starts with a clean steer box, but the mounted/restored
  // draft must survive the first effect run (mount, or the session arriving late).
  const steerSessionRef = useRef<string | null>(null);
  useEffect(() => {
    if (steerSessionRef.current === null) { steerSessionRef.current = sessionKey; return; }
    if (steerSessionRef.current !== sessionKey) {
      steerSessionRef.current = sessionKey;
      setSteer(""); setSteerMode("queue");
    }
  }, [sessionKey]);
  const retry = retryLabels(live?.resumable);
  // Rewind needs a current-attempt checkpoint on a container lane; the server re-checks all of this.
  const checkpointSha = (live as (LiveNode & { checkpointStartSha?: string }) | null)?.checkpointStartSha;
  const rewindUnavailable = readOnly || legacyCommand ? "Rewind is not available here"
    : status === "done" ? "A done node cannot be rewound"
    : live?.isolation !== "container" ? "Rewind is only available for container lane nodes"
    : runLocked || graphRunning ? "Pause the run to rewind this node"
    : !checkpointSha ? (live?.attempt ? "No checkpoint for this attempt yet" : "This node has not started yet — no checkpoint to rewind to")
    : null;

  const sendSteer = async (mode: "queue" | "interrupt" = steerMode): Promise<boolean> => {
    const t = steer.trim();
    if (readOnly || !t || steering) return false;
    if (!navigator.onLine) { setErrors(["You're offline — message not sent"]); return false; }
    setSteering(true); setErrors([]);
    const key = queue.add(t);
    setSteer("");
    scroll.follow();
    try { await client.nodeMessage(graph.name, node.id, t, mode); return true; }
    catch (e) {
      queue.remove(key);
      setSteer((cur) => (cur.trim() ? cur : t));
      setErrors(e instanceof ApiError ? e.errors.map(humanError) : [humanError(e)]);
      return false;
    }
    finally { setSteering(false); }
  };

  const act = async (fn: () => Promise<unknown>) => {
    if (readOnly || busy) return;
    setBusy(true); setErrors([]); setRetryBlocked(false);
    try { await fn(); onAction(); }
    catch (e) { setErrors(e instanceof ApiError ? e.errors.map(humanError) : [humanError(e)]); }
    finally { setBusy(false); }
  };
  // Retry / Start fresh POSTs need a connected model, like the header Run button.
  const retryNode = (opts?: { fresh?: boolean }) => {
    if (noModel) { setRetryBlocked(true); setErrors([]); return; }
    setRetryBlocked(false);
    void act(() => client.retryNode(graph.name, node.id, opts));
  };
  // Two-click confirms like Rewind: stop one running node / skip a waiting-held node.
  const stopNode = () => {
    if (busy || status !== "running") return;
    if (!stopArm) { setStopArm(true); return; }
    setStopArm(false);
    void act(() => client.stopNode(graph.name, node.id));
  };
  const skipNode = () => {
    if (busy || !["waiting", "held", "needs-user"].includes(status)) return;
    if (!skipArm) { setSkipArm(true); return; }
    setSkipArm(false);
    void act(() => client.skipNode(graph.name, node.id));
  };
  // Two-click inline confirm: the first click arms the button ("Confirm rewind?") for 3 s.
  const rewind = () => {
    if (rewindUnavailable || busy) return;
    if (!rewindArm) { setRewindArm(true); return; }
    setRewindArm(false);
    void act(() => client.rewindNode(graph.name, node.id));
  };
  // PUT a whole-graph edit (delete/duplicate node). The shared ops and putEditedGraph both
  // re-validate, so orphaned inputs surface inline before any PUT; the server re-validates and
  // its 409-while-running is the backstop.
  const putEditedGraph = (next: Graph) => {
    const checked = validateGraph(next);
    if (!checked.ok) { setErrors(checked.errors); return; }
    void act(async () => { await client.putGraph(graph.name, checked.graph); });
  };
  // Two-click arm like Discard/Rewind: removes the node and all incident edges.
  const deleteNode = () => {
    if (busy) return;
    if (!deleteArmed) { setDeleteArmed(true); return; }
    setDeleteArmed(false);
    putEditedGraph(removeNodes(graph, [node.id]).graph);
  };
  const duplicateNode = () => {
    if (busy) return;
    const r = duplicateNodeOp(graph, node.id);
    if (r.errors.length) { setErrors(r.errors); return; }
    putEditedGraph(r.graph);
  };
  const open = (kind: LiveInboxItem["kind"]) => inbox.find((i) => !i.resolved && i.kind === kind);
  const question = open("question");
  const held = open("held");
  const failed = open("failed");
  const raised = inbox.find((i) => !i.resolved && String(i.kind) === "raise");
  const stKey = displayStatus(status, !!(question || held || raised));
  const st = ST[stKey];
  // Mirrors the attention branches of the composer below. The Run tab badges instead of
  // yanking the user: changing tabs here destroyed the view they were reading.
  const needsUser = !!question || !!held
    || (raised?.to !== "architect" && (isHeldStatus(status) || status === "failed" || (!!failed && status !== "running")));
  const modelEditable = !readOnly && !editing && (nodeKind(node) === "agent" || nodeKind(node) === "join")
    && (status === "waiting" || status === "failed");
  const changeModel = async (ref: string | null) => {
    if (!modelEditable || modelBusy || ref === (node.model ?? null)) return;
    setModelBusy(true); setModelError("");
    try { await client.setNodeModel(graph.name, node.id, ref); onAction(); }
    catch (e) { setModelError(errText(e)); }
    finally { setModelBusy(false); }
  };

  const questionOpts = question ? pickQuestionOptions(node, graph, question.text, question.options) : [];
  // Embedded preview: the node's .html outputs — live resolved files first, else the declared contract.
  const htmlOutputs = (live?.outputFiles?.length ? live.outputFiles : node.output.files)
    .filter((f) => /\.html?$/i.test(f));
  const previewFiles = htmlOutputs.map((f) => ({ name: f, url: client.previewUrl(graph.name, f, node.id) }));
  // Container disclosure in the Run tab: only once a lane/container exists (pre-run it would just
  // be the "starts when the node runs" empty state, which the not-run line already says).
  const hasContainer = !!live?.lane && (live?.isolation ?? effectiveIsolation(node)) !== "host";
  const containerLabel = hasContainer ? `Container ${containerShortName(live!.lane!)} · mounts ${node.mounts?.length ?? 0}` : "";
  const notRunYet = !hasSession && !legacyCommand && !isHeldStatus(status) && status !== "skipped" && status !== "done"
    && status !== "failed" && !failed && !editing;
  let composer: ReactNode;
  if (readOnly) {
    const pending = question ?? raised ?? held ?? failed;
    composer = pending ? <div className="card"><div className="cbody"><Markdown text={pending.text} /></div></div>
      : nodeKind(node) === "agent" && live?.summary ? <div className="msg ai done"><Markdown text={live.summary} /></div> : null;
  } else if (isHeldStatus(status) && raised?.to !== "architect") {
    const details = raised?.text ?? live?.failure;
    composer = <div className="card attn">
      <div className="chead"><I.Alert /><h4>{status === "needs-user" ? "Needs your help" : "Held"}</h4></div>
      <div className="cbody">{details ? <Markdown text={details} /> : statusNote(status)}</div>
      {raised && <div className="cactions"><button className="sm" disabled={busy}
        onClick={() => retryNode()}>Retry</button></div>}
    </div>;
  } else if (question) {
    const sendAnswer = (value: string) => {
      if (value.trim()) void act(async () => { await client.answer(graph.name, question.node, question.taskId!, value.trim()); setAnswer(""); });
    };
    composer = <>
      <div className="card attn">
        <div className="chead"><I.Alert /><h4>{questionOpts.length ? "Pick one" : "Question"}</h4>
          {questionOpts.length > 0 && <span className="cmeta">{questionOpts.length} options</span>}</div>
        <div className="cbody"><Markdown text={question.text} /></div>
        {questionOpts.length > 0 && <div className="pick-options">
          {questionOpts.map((o, i) => <button key={`${o.id}-${i}`} className="sm" disabled={busy}
            onClick={() => sendAnswer(o.id)}>{o.label}</button>)}
        </div>}
      </div>
      {!question.options?.length && <Composer value={answer} onChange={setAnswer} onSend={() => sendAnswer(answer)} canSend={!busy && !!answer.trim()} ariaLabel="Answer to node question" placeholder="Your answer…" />}
    </>;
  } else if (held) {
    composer = <div className="card attn">
      <div className="chead"><I.Shield /><h4>{held.reason === "graph PR merge" ? "Wants to merge the graph PR" : "Wants to run a command"}</h4></div>
      <pre className="cmd"><code>{held.text}</code></pre>
      <div className="cactions">
        <button className="primary sm" disabled={busy} onClick={() => void act(() => client.decideHeld(graph.name, held.node, held.taskId!, true))}>Allow once</button>
        <button className="danger sm" disabled={busy} onClick={() => void act(() => client.decideHeld(graph.name, held.node, held.taskId!, false))}>Deny</button>
      </div>
    </div>;
  } else if (raised?.to !== "architect" && (status === "failed" || (failed && status !== "running"))) {
    const errorLine = lastModelErrorLine(live?.lastModelError);
    composer = <div className="card fail">
      <div className="chead"><I.Fail /><h4>Failed</h4></div>
      {live?.failure && <div className="cbody"><Markdown text={live.failure} /></div>}
      {errorLine && <div className="cbody">{errorLine}</div>}
      <div className="cactions">
        <button className="primary sm" disabled={busy}
          onClick={() => retryNode()}>{retry.primary}</button>
        {retry.secondary && <button className="sm" disabled={busy} title={FRESH_RETRY_TITLE}
          onClick={() => retryNode({ fresh: true })}>{retry.secondary}</button>}
      </div>
    </div>;
  } else if (status === "skipped") {
    composer = <SkippedNote />;
  } else if (status === "waiting" && live?.model && providerCooldowns?.[live.model] && Date.parse(providerCooldowns[live.model]!) > Date.now()) {
    // A waiting node may be blocked only by its provider's cooldown: show why instead of nothing.
    composer = <ResumeNotice live={live} providerCooldowns={providerCooldowns} />;
  } else if (status === "running") {
    composer = <>
      {(live?.resumeAt || (live?.model && providerCooldowns?.[live.model] && Date.parse(providerCooldowns[live.model]!) > Date.now())) && live && <ResumeNotice live={live} providerCooldowns={providerCooldowns} />}
      <Composer value={steer} onChange={setSteer} ariaLabel="Steer this node"
        onSend={() => sendSteer(steerMode)}
        onSendAlt={() => sendSteer(steerMode === "queue" ? "interrupt" : "queue")}
        canSend={!steering && !!steer.trim()}
        leading={<button type="button" className="sm" aria-pressed={steerMode === "interrupt"}
          title={steerMode === "queue" ? "Queue" : "Steer"}
          onClick={() => setSteerMode((m) => (m === "queue" ? "interrupt" : "queue"))}>{steerMode === "queue" ? "Queue" : "Steer"}</button>}
        placeholder={steerMode === "queue" ? "Steer this node - queued for its next turn" : "Interrupt this node now - stops its current work, then sends"}
        hint={steerMode === "queue" ? "Enter to queue - it is sent at the node's next turn · ⌘↵ to interrupt now" : "Enter to interrupt now · ⌘↵ to queue instead"} />
    </>;
  } else {
    // No dock status sentence: the header chip already says it once.
    composer = status === "done" && live?.summary
      ? <div className="msg ai done"><Markdown text={`Done: ${live.summary}`} /></div>
      : null;
  }

  return (
    <aside ref={panelRef} className="panel" id="panel-node" role="tabpanel" aria-labelledby="panel-tab-node" hidden={hidden} aria-hidden={hidden || undefined} style={hidden ? { display: "none" } : undefined}>
      <div className="sheet-handle" aria-hidden="true" onTouchStart={sheetStart} onTouchEnd={sheetEnd}><span /></div>
      <div className="ph" onTouchStart={sheetStart} onTouchEnd={sheetEnd}>
        <div className="phrow">
          <button className="iconbtn back" title="Back to Architect" aria-label="Back to Architect" onClick={onBack}><I.Back /></button>
          <h2 ref={headingRef} tabIndex={-1} title={node.title} style={canEdit ? { cursor: "pointer" } : undefined}
            onClick={canEdit ? () => {
              // Phone: tap title opens the editor focused on Title (true inline edit would bypass the save path).
              if (window.matchMedia("(max-width: 759px)").matches) { setEditing(true); setNodeTab("run"); }
            } : undefined}>{node.title}</h2>
          <Chip color={st.color} label={live?.stopped ? "Stopped" : stKey === "waiting" ? "Waiting" : st.label} spin={status === "running"} />
          {nodeKind(node) === "milestone" && <PrChip pr={graphPr} />}
        </div>
        {!editing && <div className="kindrow">
          <KindIcon kind={kind} />
          <span className="kindname">{kindLabel(node)}</span>
          {(kind === "agent" || kind === "join") && <span className="metapart">{effectiveIsolation(node) === "host" ? "Host" : "In container"}</span>}
          {kind === "join" && <span className="kindmode metapart">{joinModeLabel(node)}</span>}
          {kind === "milestone" && <span className="kindmode metapart">{milestoneSpecLabel(node)}</span>}
          {kind === "condition" && <span className="kindmode metapart">{conditionRoutesLabel(node, true)}</span>}
          {usage && <span className={"kindusage metapart" + (live?.budget === "warn" ? " warn" : live?.budget === "stop" ? " stop" : "")} title={usageTitle(live?.usage)}>{usage}</span>}
          {live?.workspace && live.workspace !== "main" && <span className="kindws metapart">{live.workspace}</span>}
          {legacyTimeout !== undefined && <span className="metapart">timeout {legacyTimeout}s</span>}
          {!node.model && modelEditable && graph.defaultModel && <span className="metapart">default {modelShort(graph.defaultModel, models)}</span>}
          {!legacyCommand && <span className="metapart">{modelEditable
            ? <ModelPicker compact allowAuto autoLabel="Auto" value={node.model ?? null} models={models}
                onChange={(r) => void changeModel(r)} onAddModel={(invoker) => onOpenSettings?.("models", invoker)}
                disabled={modelBusy || !!modelsError} label="Node model" />
            : <ModelPicker compact value={node.model ?? graph.defaultModel ?? null} models={models}
                onChange={() => {}} disabled label="Node model (read-only)" placeholder="Auto" />}</span>}
          {!!node.skills?.length && node.skills.map((s) => <span className="pill" key={s}>{s}</span>)}
          {!!node.skills?.length && (kind === "agent" || kind === "join") && <span className="metapart">Default skills also apply</span>}
        </div>}
        {modelError && <div className="phmodel-err" role="alert">{modelError}</div>}
        {modelsError && <div className="phmodel-err" role="alert">Couldn't load models: {humanError(modelsError)}</div>}
        {!readOnly && !legacyCommand && !editing && (canEdit || !rewindUnavailable) && <div className="node-edit-bar">
          {canEdit && <button className="sm" onClick={() => { setEditing(true); setNodeTab("run"); }}>Edit</button>}
          {!rewindUnavailable && <button className="sm" disabled={busy}
            title="Restore this node's lane files to the checkpoint from the start of this attempt and discard its conversation"
            onClick={rewind}>{rewindArm ? "Confirm rewind?" : "Rewind to checkpoint"}</button>}
          {!graphRunning && <>
            {!runLocked && <button className="sm" disabled={busy}
              title="Re-run this node and everything downstream of it; upstream results are kept"
              onClick={() => void act(() => client.runFromHere(graph.name, node.id))}>Run from here</button>}
            <button className="sm" disabled={busy}
              title="Copy this node with no edges (v1) — reconnect it in the editor"
              onClick={duplicateNode}>Duplicate node</button>
            <button className="sm danger" disabled={busy}
              title="Remove this node and its edges from the graph"
              onClick={deleteNode}>{deleteArmed ? "Confirm delete node?" : "Delete node"}</button>
          </>}
        </div>}
        {!readOnly && !legacyCommand && !editing && (status === "running" || (live && ["waiting", "held", "needs-user"].includes(status))) && <div className="node-edit-bar">
          {status === "running" && <button className="sm danger" disabled={busy}
            title="Stop only this node; other running nodes keep going. It waits until you resume it."
            onClick={stopNode}>{stopArm ? "Confirm stop?" : "Stop node"}</button>}
          {live?.stopped && status === "waiting" && <button className="sm primary" disabled={busy}
            title="Resume this stopped node where it left off"
            onClick={() => retryNode()}>{retry.primary}</button>}
          {["waiting", "held", "needs-user"].includes(status) && !live?.stopped && <button className="sm danger" disabled={busy}
            title="Skip this node; nodes downstream of it alone are skipped too"
            onClick={skipNode}>{skipArm ? "Confirm skip?" : "Skip node"}</button>}
        </div>}
        {!editing && <details className="fold">
          <summary>Spec</summary>
          {!!node.prompt.trim() && <div className="prompt">{node.prompt}</div>}
          <div className="contract">
            <div><h5>Input contract</h5><ul>{node.input.files.length ? node.input.files.map((f) => <li key={f}>{f}</li>) : <li>No inputs</li>}</ul></div>
            <div><h5>Output contract</h5><ul>{node.output.files.length ? node.output.files.map((f) => <li key={f}>{f}</li>) : <li>No outputs</li>}</ul>
              {node.output.check && <div className="check">check: <code>{node.output.check}</code></div>}</div>
          </div>
        </details>}
      </div>
      {!editing && <div className="panel-tabs" role="tablist" aria-label="Node details">
        {NODE_TABS.map((t, i) => (
          <button key={t.id} ref={(el) => { deepTabRefs.current[i] = el; }} type="button" role="tab" id={`node-tab-${t.id}`}
            className="panel-tab" aria-selected={nodeTab === t.id} aria-controls={`node-panel-${t.id}`}
            tabIndex={nodeTab === t.id ? 0 : -1}
            onClick={() => setNodeTab(t.id)}
            onKeyDown={(e) => {
              const n = nextTabIndex(e.key, i, NODE_TABS.map(() => true));
              if (n === null) return;
              e.preventDefault();
              setNodeTab(NODE_TABS[n]!.id);
              deepTabRefs.current[n]?.focus();
            }}>{t.label}{t.id === "run" && needsUser && nodeTab !== "run" && <span className="bang" title="Needs you" aria-label="Needs you">!</span>}</button>
        ))}
      </div>}
      <div className="convo" ref={scroll.ref} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture}><div className="col">
        {/* While editing the editor owns the whole body: no conversation, results or dock beneath it. */}
        <div id="node-panel-run" role="tabpanel" aria-labelledby="node-tab-run" hidden={nodeTab !== "run"}>
          {editing ? <GraphNodeEditor client={client} graph={graph} node={node} models={models} locked={runLocked || !!graphRunning} graphKey={draftGk}
            onCancel={() => { setEditing(false); focusHeading(); }}
            onSaved={() => { setEditing(false); onAction(); onAnnounce?.("Saved"); focusHeading(); }} />
          : <>
          {(live?.attempt ?? 0) > 1 && <div className="msg sys">{attemptLabel(live)}</div>}
          {hasContainer && !readOnly && !legacyCommand && (
            <details className="fold node-container-fold" open={containerOpen} onToggle={(e) => setContainerOpen(e.currentTarget.open)}>
              <summary>{containerLabel}</summary>
              {containerOpen && <>
                {live?.lane && live?.workspaceDir && <div className="worktree">
                  <span className="wpath" title={live.workspaceDir}>{live.workspaceDir}</span>
                  <button className="iconbtn copy" title="Copy worktree path" aria-label="Copy worktree path" onClick={() => void navigator.clipboard?.writeText(live!.workspaceDir!)}><I.Copy /></button>
                </div>}
                <ContainerView client={client} graph={graph.name} node={node} live={live} visible={pageVisible} bare graphPr={nodeKind(node) === "milestone" ? graphPr : undefined} />
              </>}
            </details>)}
          {isCondition && <ConditionResult node={node} live={live} />}
          {nodeKind(node) === "join" && <JoinResult node={node} live={live} />}
          {nodeKind(node) === "milestone" && <MilestoneResult live={live} />}
          {status === "done" && <EvidenceBundle node={node} live={live} />}
          {legacyCommand && <LegacyTaskDetails node={node} live={live} />}
          {status === "skipped" && <SkippedNote />}
          {hasSession ? <>
            {stream.items.length === 0 && <div className="msg sys">{stream.connected ? "No conversation items yet." : "reconnecting…"}</div>}
            <Conversation items={stream.items} locals={queue.visible} uploadUrl={client.uploadUrl} visible={!hidden && nodeTab === "run"} />
          </> : notRunYet && <div className="msg sys">Not run yet — this node's agent session and container start when it runs.{onRunGraph && !readOnly && <>{" "}<button type="button" className="sm" onClick={onRunGraph}>Run graph</button></>}</div>}
          </>}
        </div>
        {!editing && nodeTab === "output" && (
          <div id="node-panel-output" role="tabpanel" aria-labelledby="node-tab-output">
            {previewFiles.length > 0 && (
              <div className="segmented node-output-seg" role="group" aria-label="Output">
                <button type="button" aria-pressed={outputSeg === "preview"} className={outputSeg === "preview" ? "active" : undefined}
                  onClick={() => setOutputSeg("preview")}>Preview</button>
                <button type="button" aria-pressed={outputSeg === "changes"} className={outputSeg === "changes" ? "active" : undefined}
                  onClick={() => setOutputSeg("changes")}>Changes</button>
              </div>)}
            {previewFiles.length === 0 || outputSeg === "changes" ? (
              <LaneDiffCard key={`${graph.name}:${node.id}`} client={client} graph={graph.name} node={node}
                running={status === "running" || live?.status === "running"} />
            ) : (
              <div className="card">
                <div className="chead"><I.Graph /><h4>Preview</h4></div>
                <div className="cbody">
                  <HtmlPreview key={node.id} files={previewFiles} title={node.title} />
                </div>
              </div>
            )}
          </div>)}
      </div></div>
      {!editing && (composer || (!readOnly && status === "running") || errors.length > 0) && <div className="dock" hidden={nodeTab !== "run"}><div className="col">
        {composer}
        {!readOnly && status === "running" && <div className="cactions">
          <button className="sm" disabled={busy} title="Restart in a new conversation. Uncommitted lane changes are saved in a recoverable stash."
            onClick={() => retryNode({ fresh: true })}>Start fresh</button>
        </div>}
        <Errors errors={errors} />
        {retryBlocked && <div className="errors" role="alert">Connect a model to retry —{" "}
          <button type="button" className="sm" onClick={(e) => onOpenSettings?.("models", e.currentTarget)}>Open Settings</button></div>}
      </div></div>}
    </aside>
  );
}

function EvidenceBundle({ node, live }: { node: GraphNode; live?: LiveNode | null }) {
  const evidence = live?.evidence;
  const expected = live?.outputFiles ?? node.output.files;
  const outputByPath = new Map<string, NodeEvidence["outputs"][number]>();
  const outputCount = new Map<string, number>();
  for (const output of evidence?.outputs ?? []) {
    outputByPath.set(output.path, output);
    outputCount.set(output.path, (outputCount.get(output.path) ?? 0) + 1);
  }
  const verified = evidence?.verified === true && evidence.outputs.length === expected.length
    && expected.every((path) => outputCount.get(path) === 1)
    && evidence.outputs.every((o) => /^[a-f0-9]{64}$/.test(o.sha256))
    && evidence.reports.every((r) => r.failed === 0 && r.passed === r.tests)
    && (!node.output.check || evidence.checks.some((c) => c.command === node.output.check && c.exitCode === 0));
  return <section className="card evidence-bundle" aria-label="Evidence bundle">
    <div className="chead"><I.Shield /><h4>Evidence bundle</h4><span className="cmeta">{verified ? "verified" : "unverified"}</span></div>
    <div className="cbody">
      {evidence?.checks.map((check, i) => <div key={`${i}-${check.command}`}><code>{check.command}</code> · exit {check.exitCode} · {check.durationMs} ms<pre>{check.outputTail}</pre></div>)}
      {expected.map((path) => {
        const output = outputByPath.get(path);
        return <div key={path}>{path}: {output?.sha256 ?? "unverified"}</div>;
      })}
      {evidence?.reports.map((report) => <div key={report.path}>{report.path}: {report.passed}/{report.tests} passed, {report.failed} failed{report.failed > 0 ? " · failed" : ""}</div>)}
      {!evidence && <div>Evidence is missing.</div>}
    </div>
  </section>;
}
