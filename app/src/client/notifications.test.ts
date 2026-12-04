import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type GraphSnapshot,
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
