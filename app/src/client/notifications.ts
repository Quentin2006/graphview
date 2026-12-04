import { useEffect, useRef } from "react";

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
}

export interface NotificationEvent {
  id: string;
  kind: "needs-you" | "failed" | "done";
  key: string;
  title: string;
  body: string;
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

function needsYouEvent(g: GraphSnapshot, newStops: string[] = []): NotificationEvent {
  const n = g.needYou;
  return {
    id: `needs-you:${g.key}:${newStops.length ? newStops.slice().sort().join(",") : n}`,
    kind: "needs-you",
    key: g.key,
    title: `${g.name} needs you`,
    body: `${n} ${plural(n, "item needs", "items need")} you in ${g.name}`,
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
      if (g.needYou > 0) events.push(needsYouEvent(g, g.maxAttemptRaises));
      if (g.failed > 0) events.push(failedEvent(g));
      continue;
    }
    const newStops = (g.maxAttemptRaises ?? []).filter((id) => !old.maxAttemptRaises?.includes(id));
    if (g.needYou > old.needYou || newStops.length) events.push(needsYouEvent(g, newStops));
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

// ---------- hook ----------

const DEDUPE_MS = 5000;
const recent = new Map<string, number>();

/** True when this event id was not already fired within the time window. */
function claimEvent(id: string, now: number): boolean {
  for (const [k, t] of recent) if (now - t > DEDUPE_MS) recent.delete(k);
  if (recent.has(id)) return false;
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
      if (claimEvent(ev.id, now)) showNotification(ev, (k) => open.current(k));
    }
  }, [snapshots]);
}
