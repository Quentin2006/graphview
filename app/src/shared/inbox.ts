import type { ConvItem, RunState } from "./runstate.ts";

export type InboxKind =
  | "question"
  | "spec issue"
  | "held command"
  | "checkpoint"
  | "failed"
  | "graph change"
  | "proposal";

export interface InboxItem {
  kind: InboxKind;
  /** Node id, or null for the Architect. */
  nodeId: string | null;
  preview: string;
}

export const INBOX_ORDER: InboxKind[] = [
  "question",
  "spec issue",
  "held command",
  "checkpoint",
  "failed",
  "graph change",
  "proposal",
];

function toInbox(item: ConvItem): { kind: InboxKind; preview: string } | null {
  if ("resolved" in item && item.resolved) return null;
  switch (item.kind) {
    case "question":
      return { kind: "question", preview: item.inbox ?? item.text };
    case "spec-issue":
      return { kind: "spec issue", preview: item.inbox ?? item.text };
    case "held-command":
      return { kind: "held command", preview: item.inbox ?? `Wants to run: ${item.command}` };
    case "checkpoint-card":
      return { kind: "checkpoint", preview: item.inbox ?? item.summary };
    case "fail-card":
      return { kind: "failed", preview: item.inbox ?? item.text };
    case "graph-change":
      return { kind: "graph change", preview: item.inbox ?? item.title };
    case "proposal":
      return { kind: "proposal", preview: item.inbox ?? item.title };
    default:
      return null;
  }
}

/** Everything waiting on the human, grouped by kind. */
export function inboxItems(rs: RunState): InboxItem[] {
  const out: InboxItem[] = [];
  for (const item of rs.architect) {
    const x = toInbox(item);
    if (x) out.push({ ...x, nodeId: null });
  }
  for (const [id, conv] of Object.entries(rs.conversations)) {
    const last = [...conv].reverse().map(toInbox).find(Boolean);
    if (last) out.push({ ...last, nodeId: id });
  }
  return out.sort((a, b) => INBOX_ORDER.indexOf(a.kind) - INBOX_ORDER.indexOf(b.kind));
}

export function statusCounts(rs: RunState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const n of Object.values(rs.nodes)) counts[n.status] = (counts[n.status] ?? 0) + 1;
  return counts;
}
