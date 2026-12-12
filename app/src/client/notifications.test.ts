import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type GraphSnapshot,
  claimEvent,
  type NotificationEvent,
  diffSnapshots,
  disableNotifications,
  enableNotifications,
  getNotifyPrefs,
  notifyPermission,
  notifySupported,
  setNotifyPrefs,
  showNotification,
  updateTabAttention,
  getHistory,
  recordEvent,
  clearHistory,
  getReadAt,
  markHistoryRead,
  unreadCount,
  historyTime,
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

  it("defaults to disabled, onlyWhenHidden", () => {
    stubStorage();
    expect(getNotifyPrefs()).toEqual({ enabled: false, onlyWhenHidden: true });
  });

  it("round-trips and merges patches", () => {
    const store = stubStorage();
    setNotifyPrefs({ enabled: true });
    setNotifyPrefs({ onlyWhenHidden: false });
    expect(getNotifyPrefs()).toEqual({ enabled: true, onlyWhenHidden: false });
    expect(JSON.parse(store.get("graphview:notify")!)).toEqual({ enabled: true, onlyWhenHidden: false });
  });

  it("tolerates corrupt or unavailable storage", () => {
    stubStorage({ "graphview:notify": "{nope" });
    expect(getNotifyPrefs()).toEqual({ enabled: false, onlyWhenHidden: true });
    vi.stubGlobal("localStorage", {
      getItem: () => { throw new Error("denied"); },
      setItem: () => { throw new Error("denied"); },
    });
    expect(getNotifyPrefs().enabled).toBe(false);
    expect(() => setNotifyPrefs({ enabled: true })).not.toThrow();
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

describe("in-app history", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("records newest first, dedupes by id and survives reload", () => {
    stubStorage();
    recordEvent({ ...EV, id: "a", title: "A" }, 1000);
    recordEvent({ ...EV, id: "b", title: "B" }, 2000);
    recordEvent({ ...EV, id: "a", title: "A again" }, 3000);
    const list = getHistory();
    expect(list.map((e) => e.id)).toEqual(["a", "b"]);
    expect(list[0]).toMatchObject({ title: "A again", time: 3000 });
  });

  it("counts unread entries after the last read and clears", () => {
    stubStorage();
    recordEvent({ ...EV, id: "a" }, 1000);
    recordEvent({ ...EV, id: "b" }, 2000);
    expect(unreadCount()).toBe(2);
    markHistoryRead(1500);
    expect(getReadAt()).toBe(1500);
    expect(unreadCount()).toBe(1);
    clearHistory();
    expect(getHistory()).toEqual([]);
  });

  it("ignores corrupt storage and entries with the wrong shape", () => {
    stubStorage({ "graphview:notify-history": JSON.stringify([{ id: 1 }, { id: "ok", title: "T", time: 5, kind: "done", key: "p/a", body: "" }]) });
    expect(getHistory().map((e) => e.id)).toEqual(["ok"]);
    // Older/corrupt entries missing key, kind or body would render but throw when opened.
    stubStorage({ "graphview:notify-history": JSON.stringify([
      { id: "no-key", title: "T", time: 5, kind: "done", body: "" },
      { id: "no-kind", title: "T", time: 5, key: "p/a", body: "" },
      { id: "no-body", title: "T", time: 5, kind: "done", key: "p/a" },
      { id: "bad-kind", title: "T", time: 5, kind: "nope", key: "p/a", body: "" },
    ]) });
    expect(getHistory()).toEqual([]);
    stubStorage({ "graphview:notify-history": "{nope" });
    expect(getHistory()).toEqual([]);
  });

  it("formats relative times", () => {
    const now = 1_000_000_000;
    expect(historyTime(now - 5_000, now)).toBe("just now");
    expect(historyTime(now - 5 * 60_000, now)).toBe("5m ago");
    expect(historyTime(now - 3 * 3_600_000, now)).toBe("3h ago");
    expect(historyTime(now - 2 * 86_400_000, now)).toBe("2d ago");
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
