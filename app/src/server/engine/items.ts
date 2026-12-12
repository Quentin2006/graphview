// Turns Pi Durable transcript entries (+ the live partial answer) into the flat items the UI shows.
import type { ArchDiff, ArchItem, StreamDiff, ToolKind } from "../../shared/arch.ts";
import { editDiff, splitLines, writeDiff } from "./diff.ts";
import { UPLOAD_ID_RE } from "../uploads.ts";
import { runSettings } from "./settings.ts";

export type { ArchDiff, ArchItem, StreamDiff, StreamEvent, ToolKind } from "../../shared/arch.ts";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("")
      : "";

/** Kind of the user entry that carries upload ids in `data.images` (the message content holds the base64). */
export const USER_WITH_IMAGES = "app.user";

/**
 * Kind of the entry of a hidden background turn (a raise the Architect must handle). The model sees the text as a user
 * message, but it is NOT a user message: the chat never shows it, and the queued-message view skips it.
 */
export const SYSTEM_TURN = "app.system";

/** A short text for the image parts of a message, so a tool result that is only an image still shows something. */
const imageNote = (content: unknown): string => {
  if (!Array.isArray(content)) return "";
  const imgs = content.filter((p: any) => p?.type === "image");
  if (!imgs.length) return "";
  return imgs.map((p: any) => `[image ${typeof p.mimeType === "string" ? p.mimeType : ""}, ${Math.round(((typeof p.data === "string" ? p.data.length : 0) * 3) / 4 / 1024)} KB]`).join(" ");
};

/** The `images` of a user entry's `data`, only well-formed ones (the id ends up in a URL). */
function imagesOf(data: unknown): Array<{ id: string; mime: string }> | undefined {
  const list = (data as { images?: unknown } | null | undefined)?.images;
  if (!Array.isArray(list)) return undefined;
  const out = list
    .filter((i: any) => i && typeof i.id === "string" && UPLOAD_ID_RE.test(i.id) && typeof i.mime === "string" && /^image\/[a-z0-9.+-]+$/.test(i.mime))
    .map((i: any) => ({ id: i.id as string, mime: i.mime as string }));
  return out.length ? out : undefined;
}

// ---- steering -------------------------------------------------------------------------

/** Prepended to a user's mid-task message to a node so the agent knows where it came from; stripped for display. */
export const STEER_PREFIX = "[User steering message] ";
const STEER_RE = /^\[User steering message\]\s*/;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The id of a user message. The sender (Engine.sendMessage, run.sendNodeMessage) puts a random token in the entry's
 * `data.q`; the queued inbox item and the entry it becomes both carry it, so the item keeps its id when it is consumed.
 * Messages without a token (older transcripts) are `e<entry id>`.
 */
const userToken = (data: unknown): string | undefined => {
  const q = (data as { q?: unknown } | null | undefined)?.q;
  return typeof q === "string" && UUID_RE.test(q) ? q : undefined;
};

// ---- caps -----------------------------------------------------------------------------

// Lengths are global run settings, read when an item is built (see RunSettings).
const MAX_REASONING_CHARS = () => runSettings().reasoningChars;
const MAX_OUTPUT_CHARS = () => runSettings().toolOutputChars;
const MAX_RESULT_CHARS = () => runSettings().toolResultChars;
const MAX_COMMAND_CHARS = () => runSettings().commandChars;
const MAX_DIFF_SOURCE_CHARS = () => runSettings().diffSourceChars;

const head = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(s.length - n + 1)}` : s);

const KINDS: Record<string, ToolKind> = {
  bash: "shell", powershell: "shell", run_command: "shell",
  edit: "edit", write: "write", read: "read",
  search: "search", grep: "search", find: "search",
  list_files: "list", ls: "list",
  propose_graph: "propose", ask_user: "ask", submit_output: "submit",
  inspect_run: "other",
  pause_run: "other", resume_run: "other", edit_graph: "other", restart_node: "other", message_node: "other",
  release_node: "other", notify_user: "other",
};
const kindOf = (name: string): ToolKind => KINDS[name] ?? "other";

const argsOf = (args: unknown): Record<string, any> => (args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, any>) : {});

/** The {oldText,newText} list of an edit call, repairing the shapes models send (a JSON string, one object, top-level pair). */
function editsOf(a: Record<string, any>): Array<{ oldText: string; newText: string }> {
  let edits: unknown = a.edits;
  if (typeof edits === "string") { try { edits = JSON.parse(edits); } catch { edits = undefined; } }
  if (edits && typeof edits === "object" && !Array.isArray(edits)) edits = [edits];
  const list = Array.isArray(edits) ? [...edits] : [];
  if (typeof a.oldText === "string" && typeof a.newText === "string") list.push({ oldText: a.oldText, newText: a.newText });
  return list.filter((e) => typeof e?.oldText === "string" && typeof e?.newText === "string");
}

// Diffs are pure functions of the call's arguments, but buildItems runs on every live commit: remember recent ones.
const diffCache = new Map<string, ArchDiff>();
const fnv = (s: string): string => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(36);
};
function cachedDiff(key: string, make: () => ArchDiff): ArchDiff {
  const hit = diffCache.get(key);
  if (hit) return hit;
  const d = make();
  diffCache.set(key, d);
  if (diffCache.size > 200) diffCache.delete(diffCache.keys().next().value as string);
  return d;
}

function diffOf(kind: ToolKind, callId: string, a: Record<string, any>): ArchDiff | undefined {
  const path = typeof a.path === "string" ? a.path : "";
  if (kind === "edit") {
    const edits = editsOf(a);
    if (!path || edits.length === 0) return undefined;
    const size = edits.reduce((n, e) => n + e.oldText.length + e.newText.length, 0);
    if (size > MAX_DIFF_SOURCE_CHARS()) {
      const removed = edits.reduce((n, e) => n + splitLines(e.oldText).length, 0);
      const added = edits.reduce((n, e) => n + splitLines(e.newText).length, 0);
      return { path, added, removed, lines: [], truncated: true };
    }
    return cachedDiff(`e${callId}:${size}:${fnv(JSON.stringify([path, edits]))}`, () => editDiff(path, edits));
  }
  if (kind === "write") {
    if (!path || typeof a.content !== "string") return undefined;
    const content = a.content;
    if (content.length > MAX_DIFF_SOURCE_CHARS()) return { path, added: splitLines(content).length, removed: 0, lines: [], truncated: true };
    return cachedDiff(`w${callId}:${content.length}:${fnv(path + "\0" + content)}`, () => writeDiff(path, content));
  }
  return undefined;
}

function summarize(name: string, args: any): string {
  const a = argsOf(args);
  switch (name) {
    case "read": return `read ${a.path ?? ""}${a.offset ? `:${a.offset}` : ""}`;
    case "edit": case "write": return `${name} ${a.path ?? ""}`;
    case "bash": return `bash ${head(String(a.command ?? "").split("\n")[0]!, 100)}`;
    case "run_command": return `run_command ${head(String(a.command ?? "").split(/\r?\n/)[0]!, 100)}${a.timeout != null && a.timeout !== 600 ? ` (timeout ${a.timeout}s)` : ""}`;
    case "list_files": return `list_files ${a.glob ?? "(all)"}`;
    case "search": return `search ${JSON.stringify(a.pattern ?? "")}${a.glob ? ` in ${a.glob}` : ""}`;
    case "propose_graph": {
      const g = a.graph;
      const n = Array.isArray(g?.nodes) ? g.nodes.length : "?";
      return `propose_graph (${n} nodes)`;
    }
    case "pause_run": case "resume_run": return name;
    case "edit_graph": return `edit_graph (${Array.isArray(a.graph?.nodes) ? a.graph.nodes.length : "?"} nodes)`;
    case "restart_node": return `restart_node ${a.node ?? ""}${a.fresh ? " (fresh)" : ""}`;
    case "message_node": case "release_node": return `${name} ${a.node ?? ""}`;
    case "notify_user": return `notify_user${a.node ? ` ${a.node}` : ""}`;
    case "inspect_run": return a.node ? `inspect_run ${a.node}` : "inspect_run (all nodes)";
    case "list_skills": return "list_skills";
    case "load_skill": return `load_skill ${a.name ?? ""}`;
    case "list_library": return "list_library";
    case "load_template": return `load_template ${a.name ?? ""}`;
    case "load_part": return `load_part ${a.name ?? ""}`;
    case "propose_skill": return `propose_skill ${a.name ?? ""}`;
    default: return name;
  }
}

type ToolItem = Extract<ArchItem, { kind: "tool" }>;

function toolItem(p: any): ToolItem {
  const name = String(p.name ?? "");
  const a = argsOf(p.arguments);
  const tool = kindOf(name);
  const diff = diffOf(tool, String(p.id), a);
  return {
    id: `t${p.id}`, kind: "tool", name, summary: summarize(name, a), status: "running", tool,
    ...(tool === "shell" && typeof a.command === "string" ? { command: head(a.command, MAX_COMMAND_CHARS()) } : {}),
    ...((tool === "read" || tool === "edit" || tool === "write") && typeof a.path === "string" ? { path: a.path } : {}),
    ...(diff ? { diff } : {}),
  };
}

/** The `<harness>…</harness>` block pi-durable appends to a result that has diagnostics. */
const HARNESS_BLOCK = /\n*<harness>\n[\s\S]*?\n<\/harness>\s*$/;

function exitCodeOf(data: unknown): number | undefined {
  const list = (data as { diagnostics?: unknown } | null | undefined)?.diagnostics;
  if (!Array.isArray(list)) return undefined;
  const d = list.find((x: any) => x?.code === "exit_code");
  const n = /(-?\d+)/.exec(String(d?.message ?? ""));
  return n ? Number(n[1]) : undefined;
}

export interface EntryLike { id: number; kind: string; model?: readonly any[]; data?: unknown }

/** A queued submission of the conversation's `pi.inbox` document (only the fields read here). */
export interface InboxLike { items?: ReadonlyArray<{ id: number | string; mode: string; content?: unknown; entry?: { kind?: string; data?: unknown } }> }

/**
 * `entries` must be in ascending id order. `live` is the conversation's pi.live document, `inbox` its pi.inbox document.
 *
 * Queued messages: pi-durable keeps a submission that arrived while a run is working in `pi.inbox` (`mode` "steer" is
 * placed after the current tool round, "followUp" when the run answers) and removes it in the same commit that appends
 * its entry. So every `steer`/`followUp` item there is exactly "submitted, not yet consumed". Those that carry a text
 * (our messages carry an `app.user` entry with a token) become `user` items with `queued: true`, in inbox (= submission)
 * order after everything else. Limits: notes/notifications queued the same way are not shown, and a queued
 * message that the agent never consumes (run failed) stays queued until the next input places it.
 */
export interface ItemBuildState {
  items: ArchItem[];
  toolAt: Map<string, { at: number; startedAt?: number }>;
}

/** An empty state for incremental item building: pass it to `buildItems` with each new batch of entries. */
export const createItemBuildState = (): ItemBuildState => ({ items: [], toolAt: new Map() });

/**
 * The entries of `batch` not in `seen` yet, added to `seen`. A watch window may append an entry with a lower id than
 * one already seen (appends are in commit order, and ids have holes), so this is a set, never a high-water mark.
 */
export function takeNewEntries(seen: Set<number>, batch: readonly EntryLike[]): EntryLike[] {
  const fresh: EntryLike[] = [];
  for (const e of batch) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    fresh.push(e);
  }
  return fresh;
}

/**
 * `state` (optional) carries the items and tool positions of entries already added: new entries append to it instead
 * of rebuilding the whole transcript. Entries are immutable once committed, so a long-lived watcher can call this
 * with each new window and pay only for what arrived.
 */
export function buildItems(entries: readonly EntryLike[], live: any, inbox?: InboxLike | null, state?: ItemBuildState): ArchItem[] {
  const items = state?.items ?? [];
  const toolAt = state?.toolAt ?? new Map<string, { at: number; startedAt?: number }>();
  for (const e of entries) {
    const m = e.model?.[0];
    if (e.kind === SYSTEM_TURN) continue;
    if (e.kind === "app.note") {
      items.push({ id: `e${e.id}`, kind: "sys", text: textOf(m?.content).replace(/^\[Graphview\]\s*/, "") });
    } else if (m?.role === "user") {
      const images = imagesOf(e.data);
      const q = userToken(e.data);
      items.push({ id: q ? `u${q}` : `e${e.id}`, kind: "user", text: textOf(m.content).replace(STEER_RE, ""), ...(images ? { images } : {}) });
    } else if (m?.role === "assistant") {
      const parts: any[] = typeof m.content === "string" ? [{ type: "text", text: m.content }] : Array.isArray(m.content) ? m.content : [];
      const thinking = parts.filter((p) => p?.type === "thinking").length;
      const hasText = parts.some((p) => p?.type === "text" && String(p.text ?? "").trim());
      let segment = 0;
      let buf = "";
      const flush = () => {
        if (buf.trim()) items.push({ id: segment === 0 ? `e${e.id}` : `e${e.id}.${segment}`, kind: "ai", text: buf }), segment++;
        buf = "";
      };
      parts.forEach((p, i) => {
        if (p?.type === "text") buf += String(p.text ?? "");
        else if (p?.type === "thinking") {
          flush();
          // The time of the response is the only duration on record: attribute it when thinking is all there was.
          const dur = thinking === 1 && !hasText && typeof m.durationMs === "number" ? { durationMs: Math.round(m.durationMs) } : {};
          items.push({ id: `r${e.id}.${i}`, kind: "reasoning", text: p.redacted ? "" : head(String(p.thinking ?? ""), MAX_REASONING_CHARS()), status: "done", ...dur });
        } else if (p?.type === "toolCall") {
          flush();
          toolAt.set(p.id, {
            at: items.length,
            ...(typeof m.timestamp === "number" && typeof m.durationMs === "number" ? { startedAt: m.timestamp + m.durationMs } : {}),
          });
          items.push(toolItem(p));
        }
      });
      flush();
      if (m.stopReason === "error" && m.errorMessage) items.push({ id: `x${e.id}`, kind: "sys", text: `Model error: ${m.errorMessage}` });
    } else if (m?.role === "toolResult") {
      const found = toolAt.get(m.toolCallId);
      const it = found === undefined ? undefined : items[found.at];
      if (found && it && it.kind === "tool") {
        // A new object, never a mutation: the previous snapshot shares the old one, and diffItems must see the change.
        const next: ToolItem = { ...it, status: m.isError ? "error" : "done" };
        const text = [textOf(m.content), imageNote(m.content)].filter(Boolean).join("\n");
        next.result = text.slice(0, MAX_RESULT_CHARS());
        const out = text.replace(HARNESS_BLOCK, "");
        if (out) next.output = next.tool === "shell" ? tail(out, MAX_OUTPUT_CHARS()) : head(out, MAX_OUTPUT_CHARS());
        if (next.tool === "shell") {
          const code = exitCodeOf(e.data);
          if (code !== undefined) next.exitCode = code;
          else if (!m.isError) next.exitCode = 0;
        }
        if (typeof m.durationMs === "number") next.durationMs = Math.round(m.durationMs);
        else if (typeof m.timestamp === "number" && found.startedAt !== undefined) next.durationMs = Math.max(0, m.timestamp - found.startedAt);
        if (m.isError) delete next.diff; // the edit did not happen
        items[found.at] = next;
      }
    }
  }
  // Running tools show their output so far. `out` is a copy: the live answer is not part of the durable state.
  const out = items.slice();
  for (const slot of Array.isArray(live?.tools) ? live.tools : []) {
    const found = toolAt.get(slot?.callId);
    const it = found === undefined ? undefined : out[found.at];
    if (found && it && it.kind === "tool" && it.status === "running" && typeof slot.output === "string" && slot.output) {
      out[found.at] = { ...it, output: it.tool === "shell" ? tail(slot.output, MAX_OUTPUT_CHARS()) : head(slot.output, MAX_OUTPUT_CHARS()) };
    }
  }
  const msg = live?.generation?.message;
  if (msg) {
    // The answer being streamed: its thinking parts are running/done reasoning items, its text one "live" item.
    const parts: any[] = typeof msg.content === "string" ? [{ type: "text", text: msg.content }] : Array.isArray(msg.content) ? msg.content : [];
    let liveText = "";
    let textAt = -1;
    parts.forEach((p, i) => {
      if (p?.type === "text") {
        if (textAt < 0) textAt = out.length;
        liveText += String(p.text ?? "");
      } else if (p?.type === "thinking") {
        out.push({
          id: `lr${i}`, kind: "reasoning", text: p.redacted ? "" : head(String(p.thinking ?? ""), MAX_REASONING_CHARS()),
          status: i === parts.length - 1 ? "running" : "done",
        });
      }
    });
    if (liveText.trim()) out.splice(textAt, 0, { id: "live", kind: "ai", text: liveText });
  }
  const fail = live?.runFailure;
  if (fail && !live?.run) out.push({ id: `fail${fail.taskId}`, kind: "sys", text: `Run stopped: ${fail.reason}${fail.detail ? ` (${fail.detail})` : ""}` });
  const queued = inbox?.items ?? [];
  if (queued.length) {
    const seen = new Set(out.map((i) => i.id));
    for (const q of queued) {
      if (q.mode !== "steer" && q.mode !== "followUp") continue;
      if (q.entry?.kind && q.entry.kind !== USER_WITH_IMAGES) continue; // a note or notification, not a message of the user
      const text = textOf(q.content).replace(STEER_RE, "");
      const images = imagesOf(q.entry?.data);
      if (!text.trim() && !images) continue;
      const token = userToken(q.entry?.data);
      const id = token ? `u${token}` : `q${q.id}`;
      if (seen.has(id)) continue; // the entry exists already: the inbox and the transcript were read a moment apart
      seen.add(id);
      out.push({ id, kind: "user", text, ...(images ? { images } : {}), queued: true });
    }
  }
  return out;
}

/**
 * One incremental batch, transactionally: `seen` and `state` are committed only when the build succeeds, so a
 * throwing entry leaves the caller's tracking untouched and the same entries are retried on the next tick.
 */
export function buildItemsAtomic(
  seen: ReadonlySet<number>,
  state: ItemBuildState,
  entries: readonly EntryLike[],
  live: any,
  inbox?: InboxLike | null,
): { items: ArchItem[]; seen: Set<number>; state: ItemBuildState } {
  const nextSeen = new Set(seen);
  const nextState: ItemBuildState = { items: [...state.items], toolAt: new Map(state.toolAt) };
  const items = buildItems(takeNewEntries(nextSeen, entries), live, inbox, nextState);
  return { items, seen: nextSeen, state: nextState };
}

/**
 * Events that take a client from `prev` to `next`: append/replace by id, text deltas, removals. The client appends
 * an unknown id at the END of its list, so when `next` has a new item in front of one the client already holds (a
 * message that was queued at the end), the later items are removed and appended again to restore the order.
 */
export function diffItems(prev: ArchItem[], next: ArchItem[]): StreamDiff[] {
  const events: StreamDiff[] = [];
  const old = new Map(prev.map((i) => [i.id, i]));
  const keep = new Set(next.map((i) => i.id));
  for (const p of prev) if (!keep.has(p.id)) events.push({ type: "remove", id: p.id });
  for (const n of next) {
    const o = old.get(n.id);
    if (!o) events.push({ type: "item", item: n });
    // Unchanged items keep their object identity between builds; only compare the content of the ones that changed.
    else if (o !== n && JSON.stringify(o) !== JSON.stringify(n)) {
      if (o.kind === "ai" && n.kind === "ai" && n.text.startsWith(o.text)) events.push({ type: "delta", id: n.id, text: n.text.slice(o.text.length) });
      else events.push({ type: "item", item: n });
    }
  }
  // Where would the client's list stand?
  const client = prev.filter((p) => keep.has(p.id)).map((p) => p.id);
  for (const n of next) if (!old.has(n.id)) client.push(n.id);
  const want = next.map((i) => i.id);
  if (client.length === want.length && client.every((id, i) => id === want[i])) return events;
  let p = 0;
  while (p < client.length && client[p] === want[p]) p++;
  const rest = client.slice(p);
  const wanted = want.slice(p);
  // The longest start of `wanted` that is a subsequence of `rest` can stay; the others are removed and appended again.
  let k = 0;
  let from = 0;
  while (k < wanted.length) {
    const at = rest.indexOf(wanted[k]!, from);
    if (at < 0) break;
    from = at + 1;
    k++;
  }
  const stay = new Set(wanted.slice(0, k));
  for (const id of rest) if (!stay.has(id)) events.push({ type: "remove", id });
  const byId = new Map(next.map((i) => [i.id, i]));
  for (const id of wanted.slice(k)) events.push({ type: "item", item: byId.get(id)! });
  return events;
}
