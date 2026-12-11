// Canonical server notification event (design _11 PR2): one shape for the webhook leg today
// and the Web Push transport in PR3. `id` is deterministic from durable identity (inbox item
// id, `<graph>:<node>:<seq>:failed`, `<graph>:finished:<seq>`, `<graph>:proposal:<createdAt>`)
// so replays collapse instead of duplicating.

import type { AskOption } from "./runstate.ts";

export type PushEventKind = "needs-you" | "failed" | "finished";

export interface PushAction {
  id: string;
  label: string;
}

export interface PushEvent {
  /** Deterministic dedupe/notification-tag id (see header). */
  id: string;
  kind: PushEventKind;
  projectId: string;
  graph: string;
  node?: string;
  itemId?: string;
  taskId?: number | null;
  title: string;
  body: string;
  /** Same-origin deep link (`/?project=…&graph=…&node=…&item=…`); PR1's client parses it. */
  url: string;
  /** Inline answers, only for a question with ≤2 options (notification action buttons). */
  actions?: PushAction[];
  /** Node kind, when the seam knows it; carried onto the legacy webhook payload for compat. */
  nodeKind?: string;
  /** Node's real status, when the seam has one; the legacy webhook payload's `status` field. */
  status?: string;
  at: string;
}

/** Deep link into the exact inbox item; null/undefined parts are omitted. */
export function pushEventUrl(parts: { projectId: string; graph: string; node?: string; itemId?: string }): string {
  const q = new URLSearchParams({ project: parts.projectId, graph: parts.graph });
  if (parts.node) q.set("node", parts.node);
  if (parts.itemId) q.set("item", parts.itemId);
  return `/?${q.toString()}`;
}

/** Notification actions for an ask_user question: only ≤2 options fit, legacy strings are their own label. */
export function pushEventActions(options?: Array<string | AskOption>): PushAction[] | undefined {
  if (!options?.length || options.length > 2) return undefined;
  return options.map((o) => (typeof o === "string" ? { id: o, label: o } : { id: o.id, label: o.label }));
}
