import "./panel.css";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent, type ReactNode } from "react";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { SkillProposal, SkillSummary } from "../shared/skills.ts";
import { diffGraph, lineDiff } from "../shared/graphdiff.ts";
import { diffCountsText } from "./proposalDiff.ts";
import type { ArchitectAction, GraphPrInfo, LiveInboxItem, LiveNode } from "../shared/runstate.ts";
import { nodeKind } from "../shared/validate.ts";
import { attemptLabel, conditionChoice, conditionRoutesLabel, joinModeLabel, kindLabel, milestoneSpecLabel, outputTail, pickByLabel, pickQuestionOptions, type LiveConditionFields } from "./kinds.ts";
import type { ArchItem, StreamEvent } from "../shared/arch.ts";
import { ApiError, type ProjectApi, type Proposal } from "./api.ts";
import { displayStatus, isHeldStatus, ST, type RunNodeStatus } from "./status.ts";
import { Markdown } from "./Markdown.tsx";
import { AttachButton, AttachmentStrip, ChatImages, pasteImages, useAttachments, useDropZone } from "./Attachments.tsx";
import { ActionCard, RaisedMarker, StepsGroup } from "./Timeline.tsx";
import { raisedMarkers, statusNote, weaveActions, type Block, type StepsBlock } from "./timeline.ts";
import { ModelPicker } from "./ModelPicker.tsx";
import { getSettings, useModels, settingsErrText, type ModelOption } from "./settingsApi.ts";
import { FRESH_RETRY_TITLE, lastModelErrorLine, resumeNotice, retryLabels } from "./resume.ts";
import { filterMentions, insertMention, mentionQueryAt, splitMentions, type MentionQuery } from "./mentions.ts";
import { ContainerView, PrChip } from "./ContainerView.tsx";
import { effectiveIsolation, isolationLabel } from "./container.ts";

const errText = (e: unknown): string => (e instanceof ApiError ? e.errors.join("; ") : String(e));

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

function Errors({ errors }: { errors: string[] }) {
  return errors.length ? <ul className="errors">{errors.map((e, i) => <li key={i}>{e}</li>)}</ul> : null;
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
    es.onopen = () => setConnected(true);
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
    case "ai": return <div className="msg ai"><Markdown text={item.text} /></div>;
    case "sys": return <div className="msg sys">{item.text}</div>;
  }
}

/** The conversation: user bubbles, flat assistant text, and one collapsible timeline per run of tool/reasoning items. */
function Conversation({ items, actions, raises, locals, uploadUrl, skillNames = [] }: {
  items: ArchItem[]; actions?: ArchitectAction[]; raises?: LiveInboxItem[]; locals: LocalMessage[]; uploadUrl: (id: string) => string; skillNames?: string[];
}) {
  const blocks = useMemo(() => weaveActions(items, actions), [items, actions]);
  const markers = useMemo(() => raisedMarkers(raises), [raises]);
  return <>
    {blocks.map((b) => b.kind === "steps" ? <StepsGroup key={b.id} block={b} />
      : b.kind === "action" ? <ActionCard key={b.id} action={b.action} />
      : b.kind === "raised" ? <RaisedMarker key={b.id} block={b} />
      : <ArchLine key={b.id} item={b} uploadUrl={uploadUrl} skillNames={skillNames} />)}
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
function Composer({ value, onChange, onSend, placeholder, canSend, hint, attachments = false, upload, blockedReason, attachTitle, leading, mentionSkills }: {
  value: string; onChange: (v: string) => void; onSend: (attachments: string[]) => boolean | void | Promise<boolean | void>;
  placeholder: string; canSend: boolean; hint?: string;
  attachments?: boolean;
  upload?: (file: Blob) => Promise<{ id: string }>;
  /** Set when the selected model cannot read images. */
  blockedReason?: string | null;
  attachTitle?: string;
  /** Toolbar items after the attach button (the model picker). */
  leading?: ReactNode;
  /** Effective skills offered when the user types @ at a word start. */
  mentionSkills?: SkillSummary[];
}) {
  const ta = useRef<HTMLTextAreaElement>(null);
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
  const att = useAttachments({
    upload: upload ?? (() => Promise.reject(new Error("uploads are not available here"))),
    blockedReason: attachments ? blockedReason : "Attachments are not available here",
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

  const go = canSend && !att.busy && !att.failed;
  const submit = async () => {
    if (!go) return;
    const r = await onSend(att.ready);
    if (r === true) att.clear();
  };
  const hasShots = att.items.length > 0;
  return (
    <div className={"composer" + (attachments && drop.over ? " drag-over" : "") + (blockedReason ? " blocked" : "") + (hint ? " has-hint" : "")}
      {...(attachments ? drop.props : {})}>
      {attachments && <AttachmentStrip items={att.items} onRemove={att.remove} onRetry={att.retry} />}
      <div className="mention-wrap">
      <textarea ref={ta} rows={1} value={value}
        onChange={(e) => { onChange(e.target.value); refreshQuery(e.target.value, e.target.selectionStart ?? e.target.value.length); }}
        onClick={(e) => refreshQuery(value, e.currentTarget.selectionStart ?? value.length)}
        onKeyUp={(e) => { if (!["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(e.key)) refreshQuery(value, e.currentTarget.selectionStart ?? value.length); }}
        onKeyDown={(e) => {
          if (onMentionKey(e)) return;
          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void submit(); }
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
      <div className="cbar">
        {attachments && <AttachButton onFiles={att.addFiles} disabled={!!blockedReason} title={blockedReason || attachTitle} />}
        {leading}
        <span className="chint">{hint ?? "Enter to send · Shift+Enter for newline"}</span>
        <button className="send" title={att.busy ? "Uploading images…" : "Send"} aria-label="Send" disabled={!go} onClick={() => void submit()}><I.Send /></button>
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

/**
 * Architect chat. Props: `architectModel` is GraphData.architectModel (falls back to graph.defaultModel);
 * `onRefresh` is also called after the model was changed.
 */
export function ArchitectPanel({ client, graph, proposal, actions, raises, skillProposals = [], hasArchitect, architectModel, onReview, onApprove, onDiscard, onRefresh, readOnly = false }: {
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
  /** Show the canvas diff for the pending graph proposal. Absent when there is no proposal. */
  onReview?: () => void;
  onApprove: () => Promise<void>;
  onDiscard: () => Promise<void>;
  onRefresh: () => void;
}) {
  const { items, busy, connected } = useConversationStream(hasArchitect ? client.architectStream(graph.name) : "", onRefresh);
  const [text, setText] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [sending, setSending] = useState(false);
  const [acting, setActing] = useState(false);
  const { models } = useModels();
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
  const send = async (ids: string[]): Promise<boolean> => {
    const t = text.trim();
    if (readOnly || !t || sending) return false;
    setSending(true); setError("");
    // Busy: the server queues it for the next turn; show it right away as a dimmed "Queued" bubble.
    const key = busy ? queue.add(t) : null;
    if (key) setText("");
    scroll.follow();
    try { await client.architectMessage(graph.name, t, ids); setText(""); return true; }
    catch (e) {
      if (key) { queue.remove(key); setText((cur) => (cur.trim() ? cur : t)); }
      setError(errText(e));
      return false;
    }
    finally { setSending(false); }
  };

  const chip = !hasArchitect ? <Chip color="var(--muted)" label="no Architect" />
    : !connected ? <Chip color="var(--check)" label="reconnecting…" />
    : busy ? <Chip color="var(--running)" label="thinking" spin />
    : <Chip color="var(--done)" label="idle" />;

  return (
    <aside className="panel">
      <div className="ph">
        <div className="phrow">
          <h2><span className="hico"><I.Graph /></span>Architect</h2>
          {chip}
        </div>
        {graph.nodes.length > 0 && <div className="meta">{graph.nodes.length} nodes</div>}
      </div>
      <div id="convo" ref={scroll.ref} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture}>
        <div className="col">
          {items.length === 0 && !actions?.length && queue.visible.length === 0 && <div className="msg sys">{readOnly ? "No Architect history." : busy ? "The Architect is reading the project…" : "Send a message to plan your graph."}</div>}
          <Conversation items={items} actions={actions} raises={raises} locals={queue.visible} uploadUrl={client.uploadUrl} skillNames={skillNames} />
          {skillProposals.map((p) => <SkillProposalCard key={p.id} proposal={p} busy={acting || readOnly}
            onDecide={(approve) => decideSkill(p, approve)} />)}
          {proposal && (
            <div className="card arch">
              <div className="chead"><I.Graph /><h4>Proposal v{proposal.graph.version}</h4>
                <span className="cmeta">{diffCountsText(diffGraph(graph, proposal.graph))}</span></div>
              <div className="pdiff-card-note">{proposal.graph.nodes.length} nodes · {proposal.graph.edges.length} edges · created {new Date(proposal.createdAt).toLocaleString()}</div>
              <div className="cactions">
                {onReview && <button className="sm" onClick={onReview}>Review changes</button>}
                <button className="primary sm" disabled={acting || readOnly} onClick={() => void act(onApprove, "Applied. Review git diff and commit it yourself.")}>Apply</button>
                <button className="sm" disabled={acting || readOnly} onClick={() => void act(onDiscard, "Proposal discarded.")}>Discard</button>
              </div>
            </div>
          )}
          {notice && <div className="msg sys">{notice}</div>}
          <Errors errors={error ? [error] : []} />
        </div>
      </div>
      {!readOnly && <div className="dock"><div className="col">
        {modelError && <div className="phmodel-err" role="alert">{modelError}</div>}
        <Composer value={text} onChange={setText} onSend={send} canSend={hasArchitect && !sending && !!text.trim()}
          leading={<ModelPicker compact value={model} models={models} onChange={(r) => void changeModel(r)}
            disabled={!hasArchitect || busy || sending || modelBusy} label="Architect model" placeholder="No model" />}
          placeholder="Talk to the Architect: ask why, request changes, re-plan…"
          hint={busy ? "Enter to queue - it is sent when the agent is free" : undefined}
          mentionSkills={mentionSkills}
          attachments upload={client.uploadImage} blockedReason={visionBlock(models, model)}
          attachTitle="Attach screenshots (saved with the graph so the nodes can look at them)" />
      </div></div>}
    </aside>
  );
}

/**
 * Right-hand panel for a graph that does not exist yet. Sends the goal (POST /graphs, name generated by the
 * server) and calls `onCreated(name)` on success; the parent then opens the real graph.
 */
export function NewGraphPanel({ client, onCreated, full = false }: {
  client: ProjectApi; onCreated: (name: string) => void;
  /** Draft view: fill the main area instead of sitting beside a canvas. */
  full?: boolean;
}) {
  const [text, setText] = useState("");
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [choice, setChoice] = useState<string | null>(null);
  const [initial, setInitial] = useState<string | null>(null);
  const { models } = useModels();
  const convo = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const ac = new AbortController();
    getSettings(ac.signal)
      .then((s) => setInitial(s.architectModel ?? s.effective.architectModel ?? null))
      .catch(() => { /* the server resolves the default itself */ });
    return () => ac.abort();
  }, []);
  useEffect(() => { const c = convo.current; if (c) c.scrollTop = c.scrollHeight; }, [pending, error]);
  const creating = pending !== null;
  const model = choice ?? initial;

  const send = async (ids: string[]): Promise<boolean> => {
    const goal = text.trim();
    if (!goal || creating) return false;
    setPending(goal); setText(""); setError("");
    try {
      const created = await client.createGraph(goal, { ...(choice ? { model: choice } : {}), ...(ids.length ? { attachments: ids } : {}) });
      onCreated(created.name);
      return true;
    } catch (e) {
      setPending(null); setText(goal);
      setError(e instanceof ApiError ? e.errors.join("; ") : settingsErrText(e));
      return false;
    }
  };

  return (
    <aside className={"panel" + (full ? " full" : "")}>
      <div className="ph">
        <div className="phrow">
          <h2><span className="hico"><I.Graph /></span>New graph</h2>
          {creating ? <Chip color="var(--running)" label="naming & starting…" spin /> : <Chip color="var(--done)" label="ready" />}
        </div>
      </div>
      <div id="convo" ref={convo}>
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
        <Composer value={text} onChange={setText} onSend={send} canSend={!creating && !!text.trim()}
          placeholder="Describe your goal…"
          leading={<ModelPicker compact value={model} models={models} onChange={(r) => setChoice(r)}
            disabled={creating} label="Architect model" placeholder="Default model" />}
          attachments upload={client.uploadImage} blockedReason={visionBlock(models, model)}
          attachTitle="Attach screenshots (saved with the graph so the nodes can look at them)" />
      </div></div>
    </aside>
  );
}

/** Kind-specific fields and live results, shown in the panel header. */
function KindDetails({ node, live }: { node: GraphNode; live: LiveNode | null }) {
  const kind = nodeKind(node);
  const attempt = attemptLabel(live);
  const dir = live?.workspaceDir;
  const copyDir = () => { if (dir) void navigator.clipboard?.writeText(dir); };
  return <>
    <div className="kindrow">
      <KindIcon kind={kind} />
      <span className="kindname">{kindLabel(node)}</span>
      {(kind === "agent" || kind === "join") && <span className={"iso-badge " + (effectiveIsolation(node) === "host" ? "host" : "container")}>{isolationLabel(effectiveIsolation(node))}</span>}
      {kind === "join" && <span className="kindmode">{joinModeLabel(node)}</span>}
      {kind === "milestone" && <span className="kindmode">{milestoneSpecLabel(node)}</span>}
      {kind === "condition" && <span className="kindmode">{conditionRoutesLabel(node)}</span>}
      {attempt && <span className="kindattempt">{attempt}</span>}
      {live?.workspace && live.workspace !== "main" && <span className="kindws">{live.workspace}</span>}
    </div>
    {dir && <div className="worktree">
      <span className="wpath" title={dir}>{dir}</span>
      <button className="iconbtn copy" title="Copy worktree path" aria-label="Copy worktree path" onClick={copyDir}><I.Copy /></button>
    </div>}
    {!!node.skills?.length && <div className="nodeskills">
      <span className="phlabel">Skills</span>
      {node.skills.map((s) => <span className="pill" key={s}>{s}</span>)}
    </div>}
    {!!node.skills?.length && (kind === "agent" || kind === "join") && <div className="nodeskills-note">Default skills also apply</div>}
  </>;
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
function ResumeNotice({ live }: { live: LiveNode }) {
  const now = useNow(!!live.resumeAt);
  const text = resumeNotice(live, now);
  if (!text) return null;
  return <div className="card attn resume">
    <div className="chead"><I.Alert /><h4>Reconnecting to the model</h4></div>
    <div className="cbody">{text}</div>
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
    <div className="cbody routes-label">{conditionRoutesLabel(node)}</div>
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
 * Node chat. The header shows the node's model: editable (auto = graph default) for waiting/failed nodes,
 * read-only (node.model ?? graph.defaultModel) otherwise. A change calls client.setNodeModel, then `onAction`.
 */
export function NodePanel({ client, graph, node, status, live, graphPr, inbox, onAction, onBack, readOnly = false }: {
  client: ProjectApi;
  graph: Graph; node: GraphNode; status: RunNodeStatus; live: (LiveNode & LiveConditionFields) | null;
  readOnly?: boolean;
  graphPr?: GraphPrInfo;
  inbox: LiveInboxItem[]; onAction: () => void; onBack: () => void;
}) {
  const [answer, setAnswer] = useState("");
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const { models } = useModels();
  const [modelBusy, setModelBusy] = useState(false);
  const [modelError, setModelError] = useState("");
  const isCondition = nodeKind(node) === "condition";
  const legacyCommand = readOnly && isLegacyCommand(node);
  const legacyTimeout = readOnly ? (node as { timeoutSec?: number }).timeoutSec : undefined;
  const hasSession = !!live?.conversationId;
  const stream = useConversationStream(hasSession ? client.nodeStream(graph.name, node.id) : "", onAction, live?.conversationId);
  const sessionKey = `${node.id}:${live?.conversationId ?? ""}`;
  const queue = useLocalQueue(stream.items, sessionKey);
  const scroll = useStickyScroll(stream.items, queue.visible, sessionKey);
  const [steer, setSteer] = useState("");
  const [steering, setSteering] = useState(false);
  const pageVisible = usePageVisible();
  useEffect(() => { setSteer(""); }, [node.id, live?.conversationId]);
  const retry = retryLabels(live?.resumable);

  const sendSteer = async (): Promise<boolean> => {
    const t = steer.trim();
    if (readOnly || !t || steering) return false;
    setSteering(true); setErrors([]);
    const key = queue.add(t);
    setSteer("");
    scroll.follow();
    try { await client.nodeMessage(graph.name, node.id, t); return true; }
    catch (e) {
      queue.remove(key);
      setSteer((cur) => (cur.trim() ? cur : t));
      setErrors(e instanceof ApiError ? e.errors : [String(e)]);
      return false;
    }
    finally { setSteering(false); }
  };

  const act = async (fn: () => Promise<unknown>) => {
    if (readOnly || busy) return;
    setBusy(true); setErrors([]);
    try { await fn(); setAnswer(""); onAction(); }
    catch (e) { setErrors(e instanceof ApiError ? e.errors : [String(e)]); }
    finally { setBusy(false); }
  };
  const open = (kind: LiveInboxItem["kind"]) => inbox.find((i) => !i.resolved && i.kind === kind);
  const question = open("question");
  const held = open("held");
  const failed = open("failed");
  const raised = inbox.find((i) => !i.resolved && String(i.kind) === "raise");
  const st = ST[displayStatus(status, !!(question || held || raised))];
  const modelEditable = !readOnly && (nodeKind(node) === "agent" || nodeKind(node) === "join")
    && (status === "waiting" || status === "failed");
  const changeModel = async (ref: string | null) => {
    if (!modelEditable || modelBusy || ref === (node.model ?? null)) return;
    setModelBusy(true); setModelError("");
    try { await client.setNodeModel(graph.name, node.id, ref); onAction(); }
    catch (e) { setModelError(errText(e)); }
    finally { setModelBusy(false); }
  };

  const questionOpts = question ? pickQuestionOptions(node, graph, question.text, question.options) : [];
  let composer: ReactNode;
  if (readOnly) {
    const pending = question ?? raised ?? held ?? failed;
    composer = pending ? <div className="card"><div className="cbody"><Markdown text={pending.text} /></div></div>
      : nodeKind(node) === "agent" && live?.summary ? <div className="msg ai done"><Markdown text={live.summary} /></div> : null;
  } else if (raised || isHeldStatus(status)) {
    const details = raised?.text ?? live?.failure;
    composer = <div className="card attn">
      <div className="chead"><I.Alert /><h4>{status === "needs-user" ? "Needs your help" : "Held"}</h4></div>
      <div className="cbody">{details ? <Markdown text={details} /> : statusNote(status)}</div>
      {raised && <div className="cactions"><button className="sm" disabled={busy}
        onClick={() => void act(() => client.retryNode(graph.name, node.id))}>Retry</button></div>}
    </div>;
  } else if (question) {
    const sendAnswer = (value: string) => { if (value.trim()) void act(() => client.answer(graph.name, node.id, question.taskId!, value.trim())); };
    composer = <>
      <div className="card attn">
        <div className="chead"><I.Alert /><h4>{questionOpts.length ? "Pick one" : "Question"}</h4>
          {questionOpts.length > 0 && <span className="cmeta">{questionOpts.length} options</span>}</div>
        <div className="cbody"><Markdown text={question.text} /></div>
        {questionOpts.length > 0 && <div className="pick-options">
          {questionOpts.map((o, i) => <button key={`${o}-${i}`} className="sm" disabled={busy}
            onClick={() => sendAnswer(o)}>{o}</button>)}
        </div>}
      </div>
      <Composer value={answer} onChange={setAnswer} onSend={() => sendAnswer(answer)} canSend={!busy && !!answer.trim()} placeholder="Your answer…" />
    </>;
  } else if (held) {
    composer = <div className="card attn">
      <div className="chead"><I.Shield /><h4>{held.reason === "graph PR merge" ? "Wants to merge the graph PR" : "Wants to run a command"}</h4></div>
      <pre className="cmd"><code>{held.text}</code></pre>
      <div className="cactions">
        <button className="primary sm" disabled={busy} onClick={() => void act(() => client.decideHeld(graph.name, node.id, held.taskId!, true))}>Allow once</button>
        <button className="danger sm" disabled={busy} onClick={() => void act(() => client.decideHeld(graph.name, node.id, held.taskId!, false))}>Deny</button>
      </div>
    </div>;
  } else if (status === "failed" || (failed && status !== "running")) {
    const errorLine = lastModelErrorLine(live?.lastModelError);
    composer = <div className="card fail">
      <div className="chead"><I.Fail /><h4>Failed</h4></div>
      {live?.failure && <div className="cbody"><Markdown text={live.failure} /></div>}
      {errorLine && <div className="cbody">{errorLine}</div>}
      <div className="cactions">
        <button className="primary sm" disabled={busy}
          onClick={() => void act(() => client.retryNode(graph.name, node.id))}>{retry.primary}</button>
        {retry.secondary && <button className="sm" disabled={busy} title={FRESH_RETRY_TITLE}
          onClick={() => void act(() => client.retryNode(graph.name, node.id, { fresh: true }))}>{retry.secondary}</button>}
      </div>
    </div>;
  } else if (status === "skipped") {
    composer = <SkippedNote />;
  } else if (status === "running") {
    composer = <>
      {live?.resumeAt && <ResumeNotice live={live} />}
      <Composer value={steer} onChange={setSteer} onSend={sendSteer} canSend={!steering && !!steer.trim()}
        placeholder="Steer this node - queued for its next turn" hint="Enter to queue - it is sent at the node's next turn" />
    </>;
  } else {
    composer = status === "done" && live?.summary
      ? <div className="msg ai done"><Markdown text={`Done: ${live.summary}`} /></div>
      : <div className="msg sys status">{statusNote(status)}</div>;
  }

  return (
    <aside className="panel">
      <div className="ph">
        <div className="phrow">
          <button className="iconbtn back" title="Back to Architect" aria-label="Back to Architect" onClick={onBack}><I.Back /></button>
          <h2 title={node.title}>{node.title}</h2>
          <Chip color={st.color} label={st.label} spin={status === "running"} />
          {nodeKind(node) === "milestone" && <PrChip pr={graphPr} />}
        </div>
        <KindDetails node={node} live={live} />
        {!legacyCommand && <div className="phmodel">
          <span className="phlabel">Model</span>
          {modelEditable
            ? <ModelPicker compact allowAuto autoLabel="Auto (graph default)" value={node.model ?? null} models={models}
                onChange={(r) => void changeModel(r)} disabled={modelBusy} label="Node model" />
            : <ModelPicker compact value={node.model ?? graph.defaultModel ?? null} models={models}
                onChange={() => {}} disabled label="Node model (read-only)" placeholder="Default model" />}
        </div>}
        <div className="meta">{node.id}{legacyTimeout !== undefined && ` · timeout ${legacyTimeout}s`}{!node.model && modelEditable && graph.defaultModel ? ` · default ${modelShort(graph.defaultModel, models)}` : ""}</div>
        {modelError && <div className="phmodel-err" role="alert">{modelError}</div>}
        <details className="fold">
          <summary>Contracts<span className="cmeta">{node.input.files.length || "goal"} in · {node.output.files.length + 1} out</span></summary>
          <div className="contract">
            <div><h5>Input contract</h5><ul>{node.input.files.length ? node.input.files.map((f) => <li key={f}>{f}</li>) : <li>Goal and requirements</li>}</ul></div>
            <div><h5>Output contract</h5><ul>{[...node.output.files, "summary"].map((f) => <li key={f}>{f}</li>)}</ul>
              <div className="check">check: <code>{node.output.check ?? "(none)"}</code></div></div>
          </div>
        </details>
        <details className="fold"><summary>Prompt</summary><div className="prompt">{node.prompt}</div></details>
      </div>
      <div id="convo" ref={scroll.ref} onScroll={scroll.onScroll} onClickCapture={scroll.onClickCapture}><div className="col">
        {isCondition && <ConditionResult node={node} live={live} />}
        {nodeKind(node) === "join" && <JoinResult node={node} live={live} />}
        {nodeKind(node) === "milestone" && <MilestoneResult live={live} />}
        {legacyCommand && <LegacyTaskDetails node={node} live={live} />}
        {!readOnly && !legacyCommand && (
          <ContainerView client={client} graph={graph.name} node={node} live={live} visible={pageVisible} graphPr={nodeKind(node) === "milestone" ? graphPr : undefined} />
        )}
        {status === "skipped" && <SkippedNote />}
        {hasSession ? <>
          {stream.items.length === 0 && <div className="msg sys">{stream.connected ? "No conversation items yet." : "reconnecting…"}</div>}
          <Conversation items={stream.items} locals={queue.visible} uploadUrl={client.uploadUrl} />
        </> : !legacyCommand && !isHeldStatus(status) && status !== "skipped" && status !== "done"
          && <div className="msg sys">The node has not started yet.</div>}
      </div></div>
      {(composer || (!readOnly && status === "running") || errors.length > 0) && <div className="dock"><div className="col">
        {composer}
        {!readOnly && status === "running" && <div className="cactions">
          <button className="sm" disabled={busy} title="Restart in a new conversation. Uncommitted lane changes are saved in a recoverable stash."
            onClick={() => void act(() => client.retryNode(graph.name, node.id, { fresh: true }))}>Start fresh</button>
        </div>}
        <Errors errors={errors} />
      </div></div>}
    </aside>
  );
}
