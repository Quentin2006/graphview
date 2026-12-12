import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type GraphSnapshot,
  claimEvent,
  dueEscalations,
  escalated,
  flushHeld,
  getNotifyPrefs,
  heldCount,
  heldUntil,
  inQuietHours,
  mergeQuietHours,
  pendingKey,
  reconcilePending,
  disableNotifications,
  enableNotifications,
  type NotificationEvent,
  diffSnapshots,
  notifyPermission,
  notifySupported,
  quietEndsAt,
  setNotifyPrefs,
  showNotification,
  summarizeHeld,
  updateTabAttention,
} from "./notifications.ts";

const snap = (key: string, o: Partial<GraphSnapshot> = {}): GraphSnapshot => ({
  key, name: key.split("/")[1] ?? key, status: "running", needYou: 0, failed: 0, ...o,
});
const toMap = (list: GraphSnapshot[]) => new Map(list.map((g) => [g.key, g]));

describe("diffSnapshots", () => {
  it("is silent on first load", () => {
    expect(diffSnapshots(null, [snap("p/a", { needYou: 3, failed: 1, status: "done" })])).toEqual([]);
  });

  it("detects needYou and failed increases", () => {
    const prev = toMap([snap("p/a", { needYou: 1, failed: 0 })]);
    const ev = diffSnapshots(prev, [snap("p/a", { needYou: 2, failed: 1 })]);
    expect(ev.map((e) => e.kind).sort()).toEqual(["failed", "needs-you"]);
    expect(ev.every((e) => e.key === "p/a")).toBe(true);
  });

  it("notifies on a new max-attempts raise even when the total attention count is unchanged", () => {
    const first = snap("p/a", { needYou: 1 });
    const next = snap("p/a", { needYou: 1, maxAttemptRaises: ["raise-build.2.max-attempts"] });
    expect(diffSnapshots(toMap([first]), [next])).toMatchObject([{ kind: "needs-you", id: expect.stringContaining("raise-build.2.max-attempts") }]);
    expect(diffSnapshots(toMap([next]), [next])).toEqual([]);
  });

  it("ignores decreases and unchanged state (no repeats)", () => {
    const state = [snap("p/a", { needYou: 2, failed: 1 })];
    expect(diffSnapshots(toMap(state), state)).toEqual([]);
    expect(diffSnapshots(toMap(state), [snap("p/a", { needYou: 1, failed: 0 })])).toEqual([]);
  });

  it("detects the done transition once", () => {
    const prev = toMap([snap("p/a", { status: "running" })]);
    const next = [snap("p/a", { status: "done" })];
    const ev = diffSnapshots(prev, next);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.kind).toBe("done");
    expect(diffSnapshots(toMap(next), next)).toEqual([]);
  });

  it("coalesces counts into one event per kind per graph", () => {
    const prev = toMap([snap("p/my-graph", { needYou: 0 })]);
    const ev = diffSnapshots(prev, [snap("p/my-graph", { needYou: 2 })]);
    expect(ev).toHaveLength(1);
    expect(ev[0]!.body).toBe("2 items need you in my-graph");
    const one = diffSnapshots(prev, [snap("p/my-graph", { needYou: 1 })]);
    expect(one[0]!.body).toBe("1 item needs you in my-graph");
  });

  it("skipped nodes do not look like failures", () => {
    const prev = toMap([snap("p/a", { counts: { done: 1 } })]);
    const next = [snap("p/a", { status: "done", counts: { done: 1, skipped: 2 } })];
    expect(diffSnapshots(prev, next).map((e) => e.kind)).toEqual(["done"]);
  });

  it("new graphs only notify when they already need the user", () => {
    const prev = toMap([snap("p/a")]);
    const ev = diffSnapshots(prev, [
      snap("p/a"),
      snap("p/quiet", { status: "draft" }),
      snap("p/done", { status: "done" }),
      snap("p/needy", { needYou: 1 }),
    ]);
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ kind: "needs-you", key: "p/needy" });
  });
});

describe("Architect actions and needs-you items", () => {
  const act = (id: string, title = "Paused run", reasoning = "") => ({ id, tool: "pause_run", title, reasoning });
  const item = (id: string, text = "stuck", node = "build", reason?: string) => ({ id, node, text, ...(reason ? { reason } : {}) });

  it("notifies once per new Architect action, with its title and reasoning", () => {
    const prev = toMap([snap("p/a", { actions: [act("a1")] })]);
    const next = snap("p/a", { actions: [act("a1"), act("a2", "Removed node lint", "it is redundant"), act("a3", "Restarted build")] });
    const ev = diffSnapshots(prev, [next]);
    expect(ev.map((e) => [e.kind, e.title])).toEqual([["architect", "a: Removed node lint"], ["architect", "a: Restarted build"]]);
    expect(ev[0]!.body).toBe("Architect: it is redundant");
    expect(ev[1]!.body).toBe("The Architect changed the run");
    expect(new Set(ev.map((e) => e.id)).size).toBe(2);
    expect(diffSnapshots(toMap([next]), [next])).toEqual([]);
  });

  it("does not announce actions that already existed on first load or on a newly listed graph", () => {
    expect(diffSnapshots(null, [snap("p/a", { actions: [act("a1")] })])).toEqual([]);
    expect(diffSnapshots(toMap([snap("p/x")]), [snap("p/a", { actions: [act("a1")] })])).toEqual([]);
  });

  it("notifies when the Architect hands an item to the user, once, naming the node and the problem", () => {
    const prev = toMap([snap("p/a", { needYou: 0 })]);
    const next = snap("p/a", { needYou: 1, userItems: [item("n1", "I cannot fix the lint config\nsecond line", "lint", "architect-notice")] });
    const ev = diffSnapshots(prev, [next]);
    expect(ev).toMatchObject([{ kind: "needs-you", body: "lint: I cannot fix the lint config", id: expect.stringContaining("n1") }]);
    expect(diffSnapshots(toMap([next]), [next])).toEqual([]);
  });

  it("notifies for a new item even when the needs-you count stays the same", () => {
    const prev = toMap([snap("p/a", { needYou: 1, userItems: [item("q1")] })]);
    const next = snap("p/a", { needYou: 1, userItems: [item("q2")] });
    expect(diffSnapshots(prev, [next])).toMatchObject([{ kind: "needs-you", id: expect.stringContaining("q2") }]);
  });

  it("announces a max-attempts raise once even when it is also a user item", () => {
    const prev = toMap([snap("p/a")]);
    const next = snap("p/a", { needYou: 1, maxAttemptRaises: ["r1"], userItems: [item("r1", "gave up", "build", "max-attempts")] });
    expect(diffSnapshots(prev, [next])).toHaveLength(1);
  });

  it("claimEvent never repeats a sticky event inside its long window, but only blocks a plain one briefly", () => {
    expect(claimEvent("t:1", 1000, true)).toBe(true);
    expect(claimEvent("t:1", 1000 + 60_000, true)).toBe(false);
    expect(claimEvent("t:2", 1000)).toBe(true);
    expect(claimEvent("t:2", 1000 + 1000)).toBe(false);
    expect(claimEvent("t:2", 1000 + 6000)).toBe(true);
  });

  it("honours the notification preference when showing an action", () => {
    stubStorage();
    const { created } = stubNotification("granted");
    const ev = diffSnapshots(toMap([snap("p/a")]), [snap("p/a", { actions: [act("a1")] })])[0]!;
    expect(showNotification(ev, () => {})).toBe(false);
    setNotifyPrefs({ enabled: true, onlyWhenHidden: false });
    expect(showNotification(ev, () => {})).toBe(true);
    expect(created[0]!.title).toBe("a: Paused run");
    vi.unstubAllGlobals();
  });
});

function stubStorage(initial: Record<string, string> = {}) {
  const store = new Map(Object.entries(initial));
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
  return store;
}

interface FakeNotif { title: string; opts: NotificationOptions | undefined; onclick: (() => void) | null; close: ReturnType<typeof vi.fn> }

function stubNotification(permission: string, requestResult = permission) {
  const created: FakeNotif[] = [];
  class FakeNotification {
    static permission = permission;
    static requestPermission = vi.fn(async () => {
      FakeNotification.permission = requestResult;
      return requestResult;
    });
    title: string;
    opts: NotificationOptions | undefined;
    onclick: (() => void) | null = null;
    close = vi.fn();
    constructor(title: string, opts?: NotificationOptions) {
      this.title = title;
      this.opts = opts;
      created.push(this);
    }
  }
  vi.stubGlobal("Notification", FakeNotification);
  return { created, FakeNotification };
}

const EV: NotificationEvent = { id: "needs-you:p/a:1", kind: "needs-you", key: "p/a", title: "t", body: "b" };

describe("prefs", () => {
  beforeEach(() => void 0);
  afterEach(() => vi.unstubAllGlobals());

  it("defaults to disabled, onlyWhenHidden, quiet hours off", () => {
    stubStorage();
    expect(getNotifyPrefs()).toMatchObject({
      enabled: false, onlyWhenHidden: true,
      quietHours: { enabled: false, start: "22:00", end: "08:00" },
      escalateAfterMin: 15, waitBudgetMin: 0,
    });
  });

  it("round-trips and merges patches", () => {
    const store = stubStorage();
    setNotifyPrefs({ enabled: true });
    setNotifyPrefs({ onlyWhenHidden: false });
    expect(getNotifyPrefs()).toMatchObject({ enabled: true, onlyWhenHidden: false });
    expect(JSON.parse(store.get("graphview:notify")!)).toMatchObject({ enabled: true, onlyWhenHidden: false });
  });

  it("tolerates corrupt or unavailable storage", () => {
    stubStorage({ "graphview:notify": "{nope" });
    expect(getNotifyPrefs()).toMatchObject({ enabled: false, onlyWhenHidden: true });
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    });
    expect(getNotifyPrefs().enabled).toBe(false);
    expect(() => setNotifyPrefs({ enabled: true })).not.toThrow();
  });

  it("keeps a valid quiet window and drops an invalid one", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ quietHours: { enabled: true, start: "23:30", end: "07:15" } }) });
    expect(getNotifyPrefs().quietHours).toEqual({ enabled: true, start: "23:30", end: "07:15" });
    stubStorage({ "graphview:notify": JSON.stringify({ quietHours: { enabled: true, start: "25:00", end: "nope" } }) });
    expect(getNotifyPrefs().quietHours).toEqual({ enabled: true, start: "22:00", end: "08:00" });
  });

  it("keeps the last valid clock when a time input is cleared", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ quietHours: { enabled: true, start: "23:30", end: "07:15" } }) });
    expect(setNotifyPrefs({ quietHours: { enabled: true, start: "", end: "07:15" } }).quietHours)
      .toEqual({ enabled: true, start: "23:30", end: "07:15" });
    expect(setNotifyPrefs({ quietHours: { enabled: true, start: "23:30", end: "nope" } }).quietHours)
      .toEqual({ enabled: true, start: "23:30", end: "07:15" });
    expect(getNotifyPrefs().quietHours).toEqual({ enabled: true, start: "23:30", end: "07:15" });
  });

});

describe("quiet hours", () => {
  const at = (h: number, m = 0) => new Date(2026, 0, 5, h, m);
  // Held events are module state: drop whatever a test left queued so counts start clean.
  afterEach(() => {
    setNotifyPrefs({ enabled: false });
    vi.unstubAllGlobals();
  });

  it("handles a window that wraps midnight", () => {
    const q = { enabled: true, start: "22:00", end: "08:00" };
    expect(inQuietHours(at(23), q)).toBe(true);
    expect(inQuietHours(at(2), q)).toBe(true);
    expect(inQuietHours(at(8), q)).toBe(false);
    expect(inQuietHours(at(12), q)).toBe(false);
  });

  it("handles a same-day window, and is off when disabled or empty", () => {
    const q = { enabled: true, start: "09:00", end: "17:00" };
    expect(inQuietHours(at(8, 59), q)).toBe(false);
    expect(inQuietHours(at(9), q)).toBe(true);
    expect(inQuietHours(at(17), q)).toBe(false);
    expect(inQuietHours(at(12), { ...q, enabled: false })).toBe(false);
    expect(inQuietHours(at(12), { ...q, start: "12:00", end: "12:00" })).toBe(false);
  });

  it("returns when the window ends, next day when it wraps", () => {
    const q = { enabled: true, start: "22:00", end: "08:00" };
    expect(quietEndsAt(at(23), q)).toBe(new Date(2026, 0, 6, 8).getTime());
    expect(quietEndsAt(at(2), q)).toBe(at(8).getTime());
    expect(quietEndsAt(at(12), q)).toBeNull();
  });

  it("holds events during quiet hours and a snooze, but a graph that needs you, failed or is running wakes it", () => {
    const prefs = getNotifyPrefs();
    const quiet = { ...prefs, quietHours: { enabled: true, start: "22:00", end: "08:00" } };
    const now = at(23).getTime();
    expect(heldUntil(now, quiet)).toBe(new Date(2026, 0, 6, 8).getTime());
    const snooze = new Date(now + 3_600_000).toISOString();
    // Same rule as the sidebar shelf: an idle snoozed graph holds, an awake one does not.
    expect(heldUntil(now, prefs, snooze, { status: "paused" })).toBe(now + 3_600_000);
    expect(heldUntil(now, prefs, snooze, { needYou: 1 })).toBeNull();
    expect(heldUntil(now, prefs, snooze, { failed: 1 })).toBeNull();
    expect(heldUntil(now, prefs, snooze, { status: "running" })).toBeNull();
    expect(heldUntil(now, prefs, new Date(now - 1000).toISOString())).toBeNull();
  });

  it("releases held events when quiet hours are turned off", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ enabled: true, onlyWhenHidden: false, quietHours: { enabled: true, start: "22:00", end: "08:00" } }) });
    stubNotification("granted");
    const now = at(23).getTime();
    expect(showNotification({ id: "done:p/quiet", kind: "done", key: "p/quiet", title: "t", body: "b" }, () => {}, { now })).toBe(false);
    expect(heldCount()).toBe(1);
    setNotifyPrefs({ quietHours: { enabled: false, start: "22:00", end: "08:00" } });
    expect(heldCount()).toBe(0);
    vi.unstubAllGlobals();
  });

  it("drops held events when notifications are turned off", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ enabled: true, onlyWhenHidden: false, quietHours: { enabled: true, start: "22:00", end: "08:00" } }) });
    stubNotification("granted");
    const now = at(23).getTime();
    expect(showNotification({ id: "done:p/off", kind: "done", key: "p/off", title: "t", body: "b" }, () => {}, { now })).toBe(false);
    expect(heldCount()).toBe(1);
    disableNotifications();
    expect(heldCount()).toBe(0);
    vi.unstubAllGlobals();
  });

  it("releases held notifications as one summary when the hold ends", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ enabled: true, onlyWhenHidden: false, quietHours: { enabled: true, start: "22:00", end: "08:00" } }) });
    const { created } = stubNotification("granted");
    const ev = (id: string, key: string): NotificationEvent => ({ id, kind: "done", key, title: id, body: id });
    const now = at(23).getTime();
    expect(showNotification(ev("done:p/a", "p/a"), () => {}, { now })).toBe(false);
    expect(showNotification(ev("done:p/b", "p/b"), () => {}, { now })).toBe(false);
    expect(heldCount()).toBe(2);
    expect(flushHeld(now)).toBe(0);
    expect(flushHeld(at(8).setDate(6))).toBe(2);
    expect(heldCount()).toBe(0);
    expect(created).toHaveLength(1);
    expect(created[0]!.title).toBe("2 updates while you were away");
    expect(created[0]!.opts?.body).toContain("a, b");
    vi.unstubAllGlobals();
  });

  it("summarizes nothing when nothing is held", () => {
    expect(summarizeHeld([])).toBeNull();
    expect(summarizeHeld([{ id: "x", kind: "failed", key: "p/a", title: "t", body: "b" }])).toMatchObject({ kind: "digest", key: "p/a", title: "1 update while you were away" });
  });

  it("treats a cleared time input as quiet hours off, keeping a valid window", () => {
    const q = { enabled: true, start: "22:00", end: "08:00" };
    expect(mergeQuietHours(q, { start: "" })).toEqual({ enabled: false, start: "22:00", end: "08:00" });
    expect(mergeQuietHours(q, { end: "" })).toEqual({ enabled: false, start: "22:00", end: "08:00" });
    // Re-enabling after a clear uses the kept valid window instead of an invalid clock.
    expect(mergeQuietHours(mergeQuietHours(q, { start: "" }), { enabled: true })).toEqual({ enabled: true, start: "22:00", end: "08:00" });
    // A normal edit leaves the window alone.
    expect(mergeQuietHours(q, { start: "23:30" })).toEqual({ enabled: true, start: "23:30", end: "08:00" });
  });
});

describe("escalation ladder", () => {
  const ev = (id = "i1"): NotificationEvent => ({ id, kind: "needs-you", key: "p/a", title: "a needs you", body: "b", sticky: true });

  it("is due once per level, capped, and off at 0 minutes", () => {
    const pending = new Map([["i1", { at: 0, level: 0, ev: ev() }]]);
    expect(dueEscalations(pending, 10 * 60_000, 10)).toEqual([{ id: "i1", level: 1 }]);
    expect(dueEscalations(pending, 10 * 60_000, 0)).toEqual([]);
    pending.set("i1", { at: 0, level: 3, ev: ev() });
    expect(dueEscalations(pending, 100 * 60_000, 10)).toEqual([]);
  });

  it("re-announces with the wait and the original title", () => {
    const e = escalated(ev(), 2, 10);
    expect(e.title).toBe("Still waiting (20 min): a needs you");
    expect(e.body).toBe("No answer yet · b");
    expect(e.id).toBe("i1");
  });

  it("keys pending items by graph, so one graph's item cannot shadow another's", () => {
    const item = (id: string) => ({ id, node: "build", text: "stuck" });
    const pending = new Map<string, { at: number; level: number; ev: NotificationEvent }>();
    reconcilePending(pending, [snap("p/a", { userItems: [item("raise-build.1.needs-input")] }), snap("p/b", { userItems: [item("raise-build.1.needs-input")] })], 0);
    expect([...pending.keys()].sort()).toEqual([pendingKey("p/a", "raise-build.1.needs-input"), pendingKey("p/b", "raise-build.1.needs-input")].sort());
    // p/a resolves: only its entry goes, p/b keeps its own.
    reconcilePending(pending, [snap("p/b", { userItems: [item("raise-build.1.needs-input")] })], 1000);
    expect([...pending.keys()]).toEqual([pendingKey("p/b", "raise-build.1.needs-input")]);
  });
});

describe("permission", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports unsupported without Notification", () => {
    stubStorage();
    vi.stubGlobal("Notification", undefined);
    expect(notifySupported()).toBe(false);
    expect(notifyPermission()).toBe("unsupported");
  });

  it("enable stores enabled only when granted", async () => {
    stubStorage();
    stubNotification("default", "denied");
    expect(await enableNotifications()).toBe("denied");
    expect(getNotifyPrefs().enabled).toBe(false);

    stubNotification("default", "granted");
    expect(await enableNotifications()).toBe("granted");
    expect(getNotifyPrefs().enabled).toBe(true);
    disableNotifications();
    expect(getNotifyPrefs().enabled).toBe(false);
  });
});

describe("showNotification", () => {
  afterEach(() => vi.unstubAllGlobals());

  function hiddenDoc(hidden: boolean) {
    vi.stubGlobal("document", { visibilityState: hidden ? "hidden" : "visible", hasFocus: () => !hidden });
  }

  it("does nothing when disabled or not granted", () => {
    stubStorage();
    hiddenDoc(true);
    const { created } = stubNotification("granted");
    expect(showNotification(EV, vi.fn())).toBe(false);
    setNotifyPrefs({ enabled: true });
    stubNotification("denied");
    expect(showNotification(EV, vi.fn())).toBe(false);
    expect(created).toHaveLength(0);
  });

  it("skips when the page is visible and focused and onlyWhenHidden", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ enabled: true, onlyWhenHidden: true }) });
    hiddenDoc(false);
    const { created } = stubNotification("granted");
    expect(showNotification(EV, vi.fn())).toBe(false);
    setNotifyPrefs({ onlyWhenHidden: false });
    expect(showNotification(EV, vi.fn())).toBe(true);
    expect(created).toHaveLength(1);
  });

  it("creates a tagged notification when hidden; click focuses, opens and closes", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ enabled: true, onlyWhenHidden: true }) });
    hiddenDoc(true);
    const focus = vi.fn();
    vi.stubGlobal("window", { focus });
    const { created } = stubNotification("granted");
    const onClick = vi.fn();
    expect(showNotification(EV, onClick)).toBe(true);
    const n = created[0]!;
    expect(n.opts?.tag).toBe(EV.id);
    expect(n.opts?.body).toBe("b");
    n.onclick!();
    expect(focus).toHaveBeenCalled();
    expect(onClick).toHaveBeenCalledWith("p/a");
    expect(n.close).toHaveBeenCalled();
  });

  it("never throws", () => {
    stubStorage({ "graphview:notify": JSON.stringify({ enabled: true, onlyWhenHidden: false }) });
    class Boom {
      static permission = "granted";
      constructor() { throw new Error("boom"); }
    }
    vi.stubGlobal("Notification", Boom);
    expect(() => showNotification(EV, vi.fn())).not.toThrow();
    expect(showNotification(EV, vi.fn())).toBe(false);
  });
});

describe("updateTabAttention", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("sets and restores the title", () => {
    const doc = { title: "Graphview" };
    vi.stubGlobal("document", doc);
    updateTabAttention(3, 0);
    expect(doc.title).toBe("(3) Graphview");
    updateTabAttention(0, 2);
    expect(doc.title).toBe("! Graphview");
    updateTabAttention(1, 0, "Simplify graph nodes");
    expect(doc.title).toBe("(1) Simplify graph nodes · Graphview");
    updateTabAttention(0, 0, "Simplify graph nodes");
    expect(doc.title).toBe("Simplify graph nodes · Graphview");
    updateTabAttention(0, 0);
    expect(doc.title).toBe("Graphview");
  });
});
