import { useEffect, useRef } from "react";
import { snoozeWakes } from "./sidebarOrder.ts";

export interface GraphSnapshot {
  /** `${projectId}/${graphName}` */
  key: string;
  name: string;
  /** run status: draft|running|paused|done|attention */
  status: string;
  needYou: number;
  /** ISO wake time when the graph is snoozed; calmer events are held until then. */
  snoozeUntil?: string | null;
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
  kind: "needs-you" | "failed" | "done" | "architect" | "digest";
  key: string;
  title: string;
  body: string;
  /** Carries the id of a concrete item or action: never fired twice, even when a stale list briefly drops it. */
  sticky?: boolean;
}

/** A daily quiet window in local time, `HH:MM`; it may wrap midnight (22:00 -> 08:00). */
export interface QuietHours {
  enabled: boolean;
  start: string;
  end: string;
}

export interface NotifyPrefs {
  enabled: boolean;
  onlyWhenHidden: boolean;
  quietHours: QuietHours;
  /** Minutes an unanswered needs-you item waits before it is announced again (0 = off). */
  escalateAfterMin: number;
  /** Minutes a run may wait for the user before it is paused (0 = off). */
  waitBudgetMin: number;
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

const DEFAULT_PREFS: NotifyPrefs = {
  enabled: false,
  onlyWhenHidden: true,
  quietHours: { enabled: false, start: "22:00", end: "08:00" },
  escalateAfterMin: 15,
  waitBudgetMin: 0,
};

const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** `HH:MM` -> minutes of day; null when it is not a valid clock time. */
export function parseClock(s: unknown): number | null {
  if (typeof s !== "string" || !CLOCK_RE.test(s)) return null;
  const [h, m] = s.split(":").map(Number);
  return h! * 60 + m!;
}

const minutesOf = (d: Date): number => d.getHours() * 60 + d.getMinutes();

/** True inside the quiet window. A disabled window, an invalid clock or start === end is never quiet. */
export function inQuietHours(now: Date | number, q: QuietHours): boolean {
  if (!q.enabled) return false;
  const start = parseClock(q.start), end = parseClock(q.end);
  if (start === null || end === null || start === end) return false;
  const m = minutesOf(new Date(now));
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/** When the current quiet window ends (ms), or null when it is not quiet now. */
export function quietEndsAt(now: Date | number, q: QuietHours): number | null {
  if (!inQuietHours(now, q)) return null;
  const d = new Date(now);
  const end = parseClock(q.end)!;
  const out = new Date(d);
  out.setHours(Math.floor(end / 60), end % 60, 0, 0);
  if (out.getTime() <= d.getTime()) out.setDate(out.getDate() + 1);
  return out.getTime();
}

/** What a held event knows about its graph: enough to mirror the sidebar's snooze rule. */
export interface HeldGraph {
  snoozeUntil?: string | null;
  status?: string;
  failed?: number;
  needYou?: number;
  /** Fallback for callers with no graph state: needs-you / failure always wake a snooze. */
  kind?: NotificationEvent["kind"];
}

/** The snooze wake time that still holds events, or null when the graph is awake (same rule as `isSnoozedActive`). */
export function snoozeHolds(now: number, snoozeUntil?: string | null, g: HeldGraph = {}): number | null {
  const until = snoozeUntil ? Date.parse(snoozeUntil) : NaN;
  if (!Number.isFinite(until) || until <= now) return null;
  // Same wake rule as the sidebar; the kind is only a fallback when no graph state is known.
  if (snoozeWakes(g) || g.kind === "needs-you" || g.kind === "failed") return null;
  return until;
}

/** ms until the event may be shown (quiet hours, or an active graph snooze), or null when it can show now. */
export function heldUntil(now: number, prefs: NotifyPrefs, snoozeUntil?: string | null, g: HeldGraph = {}): number | null {
  const times: number[] = [];
  const quiet = quietEndsAt(now, prefs.quietHours);
  if (quiet !== null) times.push(quiet);
  const snooze = snoozeHolds(now, snoozeUntil, g);
  if (snooze !== null) times.push(snooze);
  return times.length ? Math.max(...times) : null;
}

const nonNeg = (v: unknown, fallback: number): number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;

export function getNotifyPrefs(): NotifyPrefs {
  try {
    const raw = globalThis.localStorage?.getItem(PREFS_KEY);
    if (!raw) return { ...DEFAULT_PREFS, quietHours: { ...DEFAULT_PREFS.quietHours } };
    const p = JSON.parse(raw) as Partial<NotifyPrefs> | null;
    const q = (p?.quietHours ?? {}) as Partial<QuietHours>;
    return {
      enabled: typeof p?.enabled === "boolean" ? p.enabled : DEFAULT_PREFS.enabled,
      onlyWhenHidden:
        typeof p?.onlyWhenHidden === "boolean" ? p.onlyWhenHidden : DEFAULT_PREFS.onlyWhenHidden,
      quietHours: {
        enabled: typeof q.enabled === "boolean" ? q.enabled : DEFAULT_PREFS.quietHours.enabled,
        start: parseClock(q.start) !== null ? q.start! : DEFAULT_PREFS.quietHours.start,
        end: parseClock(q.end) !== null ? q.end! : DEFAULT_PREFS.quietHours.end,
      },
      escalateAfterMin: nonNeg(p?.escalateAfterMin, DEFAULT_PREFS.escalateAfterMin),
      waitBudgetMin: nonNeg(p?.waitBudgetMin, DEFAULT_PREFS.waitBudgetMin),
    };
  } catch {
    return { ...DEFAULT_PREFS, quietHours: { ...DEFAULT_PREFS.quietHours } };
  }
}

/**
 * Merge a quiet-hours edit. A cleared time input ("") means the window is off: keep the stored
 * window valid (and disable it) instead of leaving an invalid clock that silently disables
 * quiet hours until the next reload.
 */
export function mergeQuietHours(q: QuietHours, patch: Partial<QuietHours>): QuietHours {
  const next = { ...q, ...patch };
  if (next.start !== "" && next.end !== "") return next;
  return {
    enabled: false,
    start: parseClock(next.start) === null ? DEFAULT_PREFS.quietHours.start : next.start,
    end: parseClock(next.end) === null ? DEFAULT_PREFS.quietHours.end : next.end,
  };
}

/**
 * Merge a patch into the stored prefs; returns the resulting prefs. A `quietHours` patch replaces the whole window,
 * except that an empty or invalid clock keeps the last valid time (a cleared time input must not silently disable it).
 */
export function setNotifyPrefs(patch: Partial<NotifyPrefs>): NotifyPrefs {
  const cur = getNotifyPrefs();
  const next = { ...cur, ...patch };
  if (patch.quietHours) {
    const q = patch.quietHours;
    next.quietHours = {
      enabled: q.enabled ?? cur.quietHours.enabled,
      start: parseClock(q.start) !== null ? q.start! : cur.quietHours.start,
      end: parseClock(q.end) !== null ? q.end! : cur.quietHours.end,
    };
  }
  try {
    globalThis.localStorage?.setItem(PREFS_KEY, JSON.stringify(next));
  } catch {
    // storage unavailable: ignore
  }
  // Turning quiet hours or notifications off must not leave events queued until the old window ends.
  if (!next.enabled) held.length = 0;
  else if (!next.quietHours.enabled) flushHeld();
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

// ---------- held notifications (quiet hours / snooze) ----------

interface HeldNotify { ev: NotificationEvent; onClick: (key: string) => void; until: number; graph: HeldGraph }

const held: HeldNotify[] = [];
/** The latest snapshot per graph, so queued events are re-evaluated when a snooze is cleared or a graph wakes. */
const latest = new Map<string, GraphSnapshot>();

/** How many notifications are waiting for quiet hours or a snooze to end. */
export function heldCount(): number {
  return held.length;
}

/** Queue an event until `until`; a repeat of the same event id replaces the queued one. */
function hold(ev: NotificationEvent, onClick: (key: string) => void, until: number, graph: HeldGraph): void {
  const i = held.findIndex((h) => h.ev.id === ev.id);
  const entry = { ev, onClick, until, graph };
  if (i >= 0) held[i] = entry;
  else held.push(entry);
}

/** One summary event for everything held, or null when nothing is. */
export function summarizeHeld(events: NotificationEvent[]): NotificationEvent | null {
  if (!events.length) return null;
  const keys = [...new Set(events.map((e) => e.key))];
  const names = [...new Set(events.map((e) => e.key.split("/")[1] ?? e.key))];
  const n = events.length;
  return {
    id: `held:${keys.sort().join(",")}:${n}`,
    kind: "digest",
    key: keys[0]!,
    title: `${n} update${n === 1 ? "" : "s"} while you were away`,
    body: `${names.slice(0, 3).join(", ")}${names.length > 3 ? ` and ${names.length - 3} more` : ""}${n > keys.length ? ` · ${n} events` : ""}`,
  };
}

/**
 * Show one summary for the held events whose hold has ended and drop them from the queue.
 * Re-evaluates every queued event against the current prefs and snooze, so clearing a
 * snooze or turning quiet hours off releases them right away. Returns how many were released.
 */
export function flushHeld(now: number = Date.now()): number {
  const prefs = getNotifyPrefs();
  const due: HeldNotify[] = [];
  for (const h of [...held]) {
    const g = latest.get(h.ev.key);
    const until = heldUntil(now, prefs, g ? g.snoozeUntil : h.graph.snoozeUntil, { ...h.graph, ...g, kind: h.ev.kind });
    if (until !== null) {
      h.until = until;
      continue;
    }
    const i = held.indexOf(h);
    if (i >= 0) held.splice(i, 1);
    due.push(h);
  }
  if (!due.length) return 0;
  const summary = summarizeHeld(due.map((h) => h.ev));
  if (summary) showNotification(summary, () => due[0]!.onClick(due[0]!.ev.key), { now });
  return due.length;
}

// ---------- escalation ladder ----------

export interface PendingNotify {
  /** When this item was last announced. */
  at: number;
  /** Announcements so far (0 = the original one). */
  level: number;
  ev: NotificationEvent;
}

/** Inbox ids are only unique inside one graph, so pending items are keyed by graph too. */
export function pendingKey(graphKey: string, itemId: string): string {
  return `${graphKey}\u0000${itemId}`;
}

/** Keep pending escalation entries in step with the open needs-you items. */
export function reconcilePending(pending: Map<string, PendingNotify>, snapshots: GraphSnapshot[], now: number): void {
  const open = new Set<string>();
  for (const g of snapshots) for (const item of g.userItems ?? []) open.add(pendingKey(g.key, item.id));
  for (const id of [...pending.keys()]) if (!open.has(id)) pending.delete(id);
  for (const g of snapshots) {
    for (const item of g.userItems ?? []) {
      const id = pendingKey(g.key, item.id);
      if (!pending.has(id)) pending.set(id, { at: now, level: 0, ev: needsYouEvent(g, [], [item]) });
    }
  }
}

/**
 * Items due for another announcement: each level waits `afterMin` more minutes,
 * capped at `maxLevel`. `afterMin <= 0` disables the ladder.
 */
export function dueEscalations(
  pending: Map<string, PendingNotify>,
  now: number,
  afterMin: number,
  maxLevel = 3,
): Array<{ id: string; level: number }> {
  if (afterMin <= 0) return [];
  const out: Array<{ id: string; level: number }> = [];
  for (const [id, p] of pending) {
    if (p.level >= maxLevel) continue;
    if (now - p.at >= afterMin * 60_000) out.push({ id, level: p.level + 1 });
  }
  return out;
}

/** The same event, re-announced with a clearer "still waiting" title. */
export function escalated(ev: NotificationEvent, level: number, afterMin: number): NotificationEvent {
  const waited = `${level * afterMin} min`;
  return { ...ev, title: `Still waiting (${waited}): ${ev.title}`, body: `No answer yet · ${ev.body}`, sticky: true };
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

/** Show a browser notification for the event. Never throws; returns whether one was created (or held for later). */
export function showNotification(
  ev: NotificationEvent,
  onClick: (key: string) => void,
  opts: { now?: number; graph?: HeldGraph } = {},
): boolean {
  try {
    const prefs = getNotifyPrefs();
    if (!prefs.enabled) return false;
    if (notifyPermission() !== "granted") return false;
    if (prefs.onlyWhenHidden && pageIsActive()) return false;
    const now = opts.now ?? Date.now();
    const graph = { ...opts.graph, kind: ev.kind };
    const until = heldUntil(now, prefs, opts.graph?.snoozeUntil, graph);
    if (until !== null) {
      hold(ev, onClick, until, graph);
      return false;
    }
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

const STICKY_MS = 30 * 60 * 1000;

/** True when this event id was not already fired within the time window (a long one for events about a concrete item or action). */
export function claimEvent(id: string, now: number, sticky = false): boolean {
  for (const [k, t] of recent) if (now - t > STICKY_MS) recent.delete(k);
  const last = recent.get(id);
  if (last !== undefined && now - last <= (sticky ? STICKY_MS : DEDUPE_MS)) return false;
  recent.set(id, now);
  return true;
}

/** Called when a run waited past the budget. Returns whether it was paused, so a failed pause can retry. */
export type WaitBudgetHandler = (key: string) => void | boolean | Promise<boolean>;

interface NotifierState {
  /** Open needs-you items by `${graphKey}:${itemId}`, for the escalation ladder. */
  pending: Map<string, PendingNotify>;
  /** Graph key -> when it started waiting for the user. */
  waitingSince: Map<string, number>;
  /** Graphs already paused by the budget: no repeat until they stop needing the user. */
  budgetFired: Set<string>;
}

const LADDER_KEY = "graphview:notify:ladder";

/**
 * The ladder state survives a reload and the Notifier remount (`key={pollKey}`); otherwise a
 * waiting run could escape the budget, and every escalation would restart at level 0.
 */
function loadNotifierState(): NotifierState {
  try {
    const raw = globalThis.sessionStorage?.getItem(LADDER_KEY);
    const p = raw
      ? (JSON.parse(raw) as { pending?: Array<[string, PendingNotify]>; waitingSince?: Array<[string, number]>; budgetFired?: string[] })
      : null;
    return {
      pending: new Map(p?.pending ?? []),
      waitingSince: new Map(p?.waitingSince ?? []),
      budgetFired: new Set(p?.budgetFired ?? []),
    };
  } catch {
    return { pending: new Map(), waitingSince: new Map(), budgetFired: new Set() };
  }
}

function saveNotifierState(s: NotifierState): void {
  try {
    globalThis.sessionStorage?.setItem(LADDER_KEY, JSON.stringify({
      pending: [...s.pending],
      waitingSince: [...s.waitingSince],
      budgetFired: [...s.budgetFired],
    }));
  } catch {
    // storage unavailable: the ladder just does not survive a reload
  }
}

/**
 * Watches the snapshots and fires notifications for new events. The first call establishes the baseline (no notifications), so
 * only start passing real data once the first load has finished.
 *
 * Also runs the away-from-desk ladder while mounted: held notifications are released when quiet hours or a
 * snooze end, unanswered needs-you items are re-announced, and a run that waits past the waiting budget is
 * handed to `onWaitBudget` (App pauses it).
 */
export function useNotifier(snapshots: GraphSnapshot[], onOpen: (key: string) => void, onWaitBudget?: WaitBudgetHandler): void {
  const prev = useRef<Map<string, GraphSnapshot> | null>(null);
  const open = useRef(onOpen);
  open.current = onOpen;
  const budget = useRef(onWaitBudget);
  budget.current = onWaitBudget;
  const state = useRef<NotifierState | null>(null);
  if (state.current === null) state.current = loadNotifierState();
  const { pending, waitingSince, budgetFired } = state.current;

  useEffect(() => {
    const events = diffSnapshots(prev.current, snapshots);
    prev.current = new Map(snapshots.map((g) => [g.key, g]));
    latest.clear();
    for (const g of snapshots) latest.set(g.key, g);
    const now = Date.now();
    for (const ev of events) {
      if (!claimEvent(ev.id, now, ev.sticky)) continue;
      showNotification(ev, (k) => open.current(k), { now, graph: snapshots.find((g) => g.key === ev.key) });
    }
    // Track what still waits for the user: escalation entries and the waiting budget.
    for (const g of snapshots) {
      // Only a running graph can be paused by the budget; a paused one must not consume it.
      if (g.needYou > 0 && g.status === "running") {
        if (!waitingSince.has(g.key)) waitingSince.set(g.key, now);
      } else {
        waitingSince.delete(g.key);
        budgetFired.delete(g.key);
      }
    }
    reconcilePending(pending, snapshots, now);
    saveNotifierState(state.current!);
    return () => {
      for (const g of snapshots) latest.delete(g.key);
    };
  }, [snapshots]);

  useEffect(() => {
    const tick = () => {
      const now = Date.now();
      flushHeld(now);
      const prefs = getNotifyPrefs();
      for (const due of dueEscalations(pending, now, prefs.escalateAfterMin)) {
        const p = pending.get(due.id);
        if (!p) continue;
        p.at = now;
        p.level = due.level;
        showNotification(escalated(p.ev, due.level, prefs.escalateAfterMin), (k) => open.current(k), { now, graph: latest.get(p.ev.key) });
      }
      if (prefs.waitBudgetMin > 0) {
        for (const [key, since] of waitingSince) {
          if (budgetFired.has(key) || now - since < prefs.waitBudgetMin * 60_000) continue;
          budgetFired.add(key);
          const paused = budget.current?.(key);
          if (paused === false) budgetFired.delete(key);
          else if (paused && typeof (paused as Promise<boolean>).then === "function") {
            void (paused as Promise<boolean>).then((ok) => {
              if (!ok) {
                budgetFired.delete(key);
                saveNotifierState(state.current!);
              }
            }, () => {
              budgetFired.delete(key);
              saveNotifierState(state.current!);
            });
          }
        }
      }
      saveNotifierState(state.current!);
    };
    const timer = setInterval(tick, 60_000);
    return () => clearInterval(timer);
  }, []);
}
