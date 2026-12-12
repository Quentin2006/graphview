import { useEffect, useRef, useState } from "react";

export interface GraphSnapshot {
  /** `${projectId}/${graphName}` */
  key: string;
  name: string;
  /** run status: draft|running|paused|done|attention */
  status: string;
  needYou: number;
  maxAttemptRaises?: string[];
  failed: number;
  /** Optional status tally; skipped nodes are finished, not failed. */
  counts?: Record<string, number>;
  /** Open items that wait for the user (not those the Architect is still handling). Used to notify on each new one. */
  userItems?: SnapshotItem[];
  /** The most recent Architect run-control actions, oldest first. */
  actions?: SnapshotAction[];
}

export interface SnapshotItem { id: string; node: string; reason?: string; text: string }
export interface SnapshotAction { id: string; tool: string; title: string; reasoning?: string }

export interface NotificationEvent {
  id: string;
  kind: "needs-you" | "failed" | "done" | "architect";
  key: string;
  title: string;
  body: string;
  /** Carries the id of a concrete item or action: never fired twice, even when a stale list briefly drops it. */
  sticky?: boolean;
}

export interface NotifyPrefs {
  enabled: boolean;
  onlyWhenHidden: boolean;
}

export type NotifyPermission = "granted" | "denied" | "default" | "unsupported";

const PREFS_KEY = "graphview:notify";
const BASE_TITLE = "Graphview";

// ---------- diffing ----------

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

const oneLine = (t: string, max = 140): string => {
  const line = t.trim().split(/\r?\n/)[0] ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** `fresh`: the items (or max-attempts raise ids) that are new since the last snapshot. */
function needsYouEvent(g: GraphSnapshot, newStops: string[] = [], fresh: SnapshotItem[] = []): NotificationEvent {
  const n = g.needYou;
  const ids = [...new Set([...newStops, ...fresh.map((i) => i.id)])];
  const one = fresh.length === 1 && newStops.length <= 1 ? fresh[0]! : null;
  return {
    id: `needs-you:${g.key}:${ids.length ? ids.sort().join(",") : n}`,
    kind: "needs-you",
    key: g.key,
    title: `${g.name} needs you`,
    body: one && one.text.trim() ? `${one.node}: ${oneLine(one.text)}` : `${n} ${plural(n, "item needs", "items need")} you in ${g.name}`,
    ...(ids.length ? { sticky: true } : {}),
  };
}

function actionEvent(g: GraphSnapshot, a: SnapshotAction): NotificationEvent {
  return {
    id: `architect:${g.key}:${a.id}`,
    kind: "architect",
    key: g.key,
    title: `${g.name}: ${a.title}`,
    body: a.reasoning?.trim() ? `Architect: ${oneLine(a.reasoning)}` : "The Architect changed the run",
    sticky: true,
  };
}

function failedEvent(g: GraphSnapshot): NotificationEvent {
  const n = g.failed;
  return {
    id: `failed:${g.key}:${n}`,
    kind: "failed",
    key: g.key,
    title: `${g.name}: ${plural(n, "node failed", "nodes failed")}`,
    body: `${n} ${plural(n, "node has", "nodes have")} failed in ${g.name}`,
  };
}

function doneEvent(g: GraphSnapshot): NotificationEvent {
  return {
    id: `done:${g.key}`,
    kind: "done",
    key: g.key,
    title: `${g.name} is done`,
    body: `The run of ${g.name} finished`,
  };
}

/**
 * Compare the previous snapshot map with the next list and return the events
 * worth notifying about. `prev === null` is the first load: nothing fires.
 * At most one event per kind per graph is produced.
 */
export function diffSnapshots(
  prev: Map<string, GraphSnapshot> | null,
  next: GraphSnapshot[],
): NotificationEvent[] {
  if (prev === null) return [];
  const events: NotificationEvent[] = [];
  const seen = new Set<string>();
  for (const g of next) {
    if (seen.has(g.key)) continue;
    seen.add(g.key);
    const old = prev.get(g.key);
    if (!old) {
      // New graph after the baseline: only notify if it already needs the user.
      if (g.needYou > 0) events.push(needsYouEvent(g, g.maxAttemptRaises, g.userItems));
      if (g.failed > 0) events.push(failedEvent(g));
      continue;
    }
    const newStops = (g.maxAttemptRaises ?? []).filter((id) => !old.maxAttemptRaises?.includes(id));
    const oldItems = new Set((old.userItems ?? []).map((i) => i.id));
    // An item that is the same as a max-attempts stop is announced once, as a stop.
    const fresh = (g.userItems ?? []).filter((i) => !oldItems.has(i.id) && !newStops.includes(i.id));
    if (g.needYou > old.needYou || newStops.length || fresh.length) events.push(needsYouEvent(g, newStops, fresh));
    const oldActions = new Set((old.actions ?? []).map((a) => a.id));
    for (const a of g.actions ?? []) if (!oldActions.has(a.id)) events.push(actionEvent(g, a));
    if (g.failed > old.failed) events.push(failedEvent(g));
    if (g.status === "done" && old.status !== "done") events.push(doneEvent(g));
  }
  return events;
}

// ---------- preferences ----------

const DEFAULT_PREFS: NotifyPrefs = { enabled: false, onlyWhenHidden: true };

export function getNotifyPrefs(): NotifyPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS };
    const p = JSON.parse(raw) as Partial<NotifyPrefs> | null;
    return {
      enabled: typeof p?.enabled === "boolean" ? p.enabled : DEFAULT_PREFS.enabled,
      onlyWhenHidden:
        typeof p?.onlyWhenHidden === "boolean" ? p.onlyWhenHidden : DEFAULT_PREFS.onlyWhenHidden,
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

/** Merge a patch into the stored prefs; returns the resulting prefs. */
export function setNotifyPrefs(patch: Partial<NotifyPrefs>): NotifyPrefs {
  const next = { ...getNotifyPrefs(), ...patch };
  try {
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // storage unavailable: ignore
  }
  return next;
}

// ---------- permission ----------

export function notifySupported(): boolean {
  return typeof (globalThis as { Notification?: unknown }).Notification !== "undefined";
}

export function notifyPermission(): NotifyPermission {
  if (!notifySupported()) return "unsupported";
  const p = Notification.permission;
  return p === "granted" || p === "denied" ? p : "default";
}

/** Must be called from a user gesture. Stores enabled=true only if granted. */
export async function enableNotifications(): Promise<NotifyPermission> {
  if (!notifySupported()) return "unsupported";
  try {
    if (Notification.permission !== "granted") await Notification.requestPermission();
  } catch {
    // blocked prompt: fall through to re-reading the permission
  }
  const perm = notifyPermission();
  if (perm === "granted") setNotifyPrefs({ enabled: true });
  return perm;
}

export function disableNotifications(): void {
  setNotifyPrefs({ enabled: false });
}

// ---------- showing ----------

function pageIsActive(): boolean {
  try {
    const doc = globalThis.document;
    if (!doc) return false;
    const visible = doc.visibilityState !== "hidden";
    const focused = typeof doc.hasFocus === "function" ? doc.hasFocus() : true;
    return visible && focused;
  } catch {
    return false;
  }
}

/** Show a browser notification for the event. Never throws; returns whether one was created. */
export function showNotification(ev: NotificationEvent, onClick: (key: string) => void): boolean {
  try {
    const prefs = getNotifyPrefs();
    if (!prefs.enabled) return false;
    if (notifyPermission() !== "granted") return false;
    if (prefs.onlyWhenHidden && pageIsActive()) return false;
    const n = new Notification(ev.title, { body: ev.body, tag: ev.id });
    n.onclick = () => {
      try {
        globalThis.window?.focus();
      } catch {
        // ignore
      }
      try {
        onClick(ev.key);
      } catch {
        // ignore
      }
      try {
        n.close();
      } catch {
        // ignore
      }
    };
    return true;
  } catch {
    return false;
  }
}

// ---------- tab title ----------

/** Prefix document.title when something needs the user; restore otherwise. */
export function updateTabAttention(totalNeedYou: number, failedTotal: number, graphTitle?: string): void {
  try {
    if (typeof document === "undefined") return;
    const title = graphTitle ? `${graphTitle} · ${BASE_TITLE}` : BASE_TITLE;
    if (totalNeedYou > 0) document.title = `(${totalNeedYou}) ${title}`;
    else if (failedTotal > 0) document.title = `! ${title}`;
    else document.title = title;
  } catch {
    // ignore
  }
}

// ---------- in-app history ----------

/** One event kept for the notification center, with the time it fired. */
export interface NotificationLogEntry {
  id: string;
  kind: NotificationEvent["kind"];
  key: string;
  title: string;
  body: string;
  time: number;
}

const HISTORY_KEY = "graphview:notify-history";
const READ_KEY = "graphview:notify-read";
const HISTORY_MAX = 50;

const HISTORY_KINDS = new Set<NotificationEvent["kind"]>(["needs-you", "failed", "done", "architect"]);

/** Entries kept in the notification center, newest first. Never throws. */
export function getHistory(): NotificationLogEntry[] {
  try {
    const raw = globalThis.localStorage?.getItem(HISTORY_KEY);
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter((e): e is NotificationLogEntry =>
        !!e && typeof e === "object"
        && typeof e.id === "string" && typeof e.title === "string" && typeof e.time === "number"
        && typeof e.key === "string" && typeof e.body === "string" && HISTORY_KINDS.has(e.kind))
      .slice(0, HISTORY_MAX);
  } catch {
    return [];
  }
}

const historyListeners = new Set<() => void>();
function emitHistory(): void {
  for (const l of historyListeners) l();
}

/** Keep an event in the center's history (deduped by id, newest first, capped). Returns the new list. */
export function recordEvent(ev: NotificationEvent, time = Date.now()): NotificationLogEntry[] {
  const list = [{ id: ev.id, kind: ev.kind, key: ev.key, title: ev.title, body: ev.body, time }, ...getHistory().filter((e) => e.id !== ev.id)]
    .slice(0, HISTORY_MAX);
  try {
    globalThis.localStorage?.setItem(HISTORY_KEY, JSON.stringify(list));
  } catch {
    // storage unavailable: nothing is persisted, so the hook's next getHistory() re-read drops this event
  }
  emitHistory();
  return list;
}

export function clearHistory(): void {
  try {
    globalThis.localStorage?.removeItem(HISTORY_KEY);
  } catch {
    // ignore
  }
  emitHistory();
}

/** When the user last opened the center; entries after it are unread. */
export function getReadAt(): number {
  try {
    const n = Number(globalThis.localStorage?.getItem(READ_KEY) ?? 0);
    return Number.isFinite(n) ? n : 0;
  } catch {
    return 0;
  }
}

export function markHistoryRead(time = Date.now()): void {
  try {
    globalThis.localStorage?.setItem(READ_KEY, String(time));
  } catch {
    // ignore
  }
}

export function unreadCount(entries: NotificationLogEntry[] = getHistory(), readAt = getReadAt()): number {
  return entries.filter((e) => e.time > readAt).length;
}

/** "just now", "5m ago", "3h ago", "2d ago". */
export function historyTime(time: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - time) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/** Live view of the notification center for the sidebar; markRead/clear update every subscriber. */
export function useNotificationHistory(): {
  entries: NotificationLogEntry[];
  unread: number;
  markRead: () => void;
  clear: () => void;
} {
  const [entries, setEntries] = useState<NotificationLogEntry[]>(() => getHistory());
  const [readAt, setReadAt] = useState(() => getReadAt());
  useEffect(() => {
    const sync = () => { setEntries(getHistory()); setReadAt(getReadAt()); };
    historyListeners.add(sync);
    return () => { historyListeners.delete(sync); };
  }, []);
  return {
    entries,
    unread: unreadCount(entries, readAt),
    markRead: () => { markHistoryRead(); setReadAt(getReadAt()); },
    clear: () => { clearHistory(); setEntries([]); },
  };
}

// ---------- hook ----------

const DEDUPE_MS = 5000;
const recent = new Map<string, number>();

const STICKY_MS = 30 * 60 * 1000;

/** True when this event id was not already fired within the time window (a long one for events about a concrete item or action). */
export function claimEvent(id: string, now: number, sticky = false): boolean {
  for (const [k, t] of recent) if (now - t > STICKY_MS) recent.delete(k);
  const last = recent.get(id);
  if (last !== undefined && now - last <= (sticky ? STICKY_MS : DEDUPE_MS)) return false;
  recent.set(id, now);
  return true;
}

/**
 * Watches the snapshots and fires notifications for new events. The first call establishes the baseline (no notifications), so
 * only start passing real data once the first load has finished.
 */
export function useNotifier(snapshots: GraphSnapshot[], onOpen: (key: string) => void): void {
  const prev = useRef<Map<string, GraphSnapshot> | null>(null);
  const open = useRef(onOpen);
  open.current = onOpen;

  useEffect(() => {
    const events = diffSnapshots(prev.current, snapshots);
    prev.current = new Map(snapshots.map((g) => [g.key, g]));
    const now = Date.now();
    for (const ev of events) {
      if (!claimEvent(ev.id, now, ev.sticky)) continue;
      recordEvent(ev, now);
      showNotification(ev, (k) => open.current(k));
    }
  }, [snapshots]);
}
