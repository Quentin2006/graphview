// Turns Pi Durable transcript entries (+ the live partial answer) into the flat items the UI shows.
import type { ArchItem, StreamEvent } from "../../shared/arch.ts";

export type { ArchItem, StreamEvent } from "../../shared/arch.ts";

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((p: any) => (p?.type === "text" ? p.text : "")).join("")
      : "";

function summarize(name: string, args: any): string {
  const a = args && typeof args === "object" ? args : {};
  switch (name) {
    case "read": return `read ${a.path ?? ""}${a.offset ? `:${a.offset}` : ""}`;
    case "list_files": return `list_files ${a.glob ?? "(all)"}`;
    case "search": return `search ${JSON.stringify(a.pattern ?? "")}${a.glob ? ` in ${a.glob}` : ""}`;
    case "propose_graph": {
      const g = a.graph;
      const n = Array.isArray(g?.nodes) ? g.nodes.length : "?";
      return `propose_graph (${n} nodes)`;
    }
    default: return name;
  }
}

export interface EntryLike { id: number; kind: string; model?: readonly any[] }

/** `entries` must be in ascending id order. `live` is the conversation's pi.live document. */
export function buildItems(entries: readonly EntryLike[], live: any): ArchItem[] {
  const items: ArchItem[] = [];
  const toolAt = new Map<string, number>();
  for (const e of entries) {
    const m = e.model?.[0];
    if (e.kind === "app.note") {
      items.push({ id: `e${e.id}`, kind: "sys", text: textOf(m?.content).replace(/^\[Graphview\]\s*/, "") });
    } else if (m?.role === "user") {
      items.push({ id: `e${e.id}`, kind: "user", text: textOf(m.content) });
    } else if (m?.role === "assistant") {
      const text = textOf(m.content);
      if (text.trim()) items.push({ id: `e${e.id}`, kind: "ai", text });
      for (const p of m.content ?? []) {
        if (p?.type !== "toolCall") continue;
        toolAt.set(p.id, items.length);
        items.push({ id: `t${p.id}`, kind: "tool", name: p.name, summary: summarize(p.name, p.arguments), status: "running" });
      }
      if (m.stopReason === "error" && m.errorMessage) items.push({ id: `x${e.id}`, kind: "sys", text: `Model error: ${m.errorMessage}` });
    } else if (m?.role === "toolResult") {
      const at = toolAt.get(m.toolCallId);
      const it = at === undefined ? undefined : items[at];
      if (it && it.kind === "tool") {
        it.status = m.isError ? "error" : "done";
        it.result = textOf(m.content).slice(0, 4000);
      }
    }
  }
  const msg = live?.generation?.message;
  const liveText = msg ? textOf(msg.content) : "";
  if (liveText.trim()) items.push({ id: "live", kind: "ai", text: liveText });
  const fail = live?.runFailure;
  if (fail && !live?.run) items.push({ id: `fail${fail.taskId}`, kind: "sys", text: `Run stopped: ${fail.reason}${fail.detail ? ` (${fail.detail})` : ""}` });
  return items;
}

/** Events that take a client from `prev` to `next`: append/replace by id, text deltas, removals. */
export function diffItems(prev: ArchItem[], next: ArchItem[]): StreamEvent[] {
  const events: StreamEvent[] = [];
  const old = new Map(prev.map((i) => [i.id, i]));
  const keep = new Set(next.map((i) => i.id));
  for (const p of prev) if (!keep.has(p.id)) events.push({ type: "remove", id: p.id });
  for (const n of next) {
    const o = old.get(n.id);
    if (!o) events.push({ type: "item", item: n });
    else if (JSON.stringify(o) !== JSON.stringify(n)) {
      if (o.kind === "ai" && n.kind === "ai" && n.text.startsWith(o.text)) events.push({ type: "delta", id: n.id, text: n.text.slice(o.text.length) });
      else events.push({ type: "item", item: n });
    }
  }
  return events;
}
