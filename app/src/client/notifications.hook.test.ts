// @vitest-environment jsdom
// Regression: the away-from-desk ladder lives in refs and a timer, so only a hook test
// catches the waiting budget firing twice, the escalation key colliding across graphs,
// or a held event never being released when its snooze is cleared.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldCount, setNotifyPrefs, useNotifier, type GraphSnapshot } from "./notifications.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const snap = (key: string, o: Partial<GraphSnapshot> = {}): GraphSnapshot => ({
  key, name: key.split("/")[1] ?? key, status: "running", needYou: 0, failed: 0, ...o,
});
const item = (id: string, node = "build") => ({ id, node, text: "stuck" });

function stubStorage() {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
  });
}

function stubNotification() {
  const created: Array<{ title: string; opts: NotificationOptions | undefined }> = [];
  class FakeNotification {
    static permission = "granted";
    static requestPermission = vi.fn(async () => "granted");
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
  return { created };
}

function Probe({ snapshots, onBudget }: { snapshots: GraphSnapshot[]; onBudget: (key: string) => boolean }) {
  useNotifier(snapshots, () => {}, onBudget);
  return null;
}

describe("useNotifier ladder", () => {
  let root: Root | null = null;
  let container: HTMLElement;
  let created: Array<{ title: string }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-05T12:00:00"));
    globalThis.sessionStorage?.clear();
    stubStorage();
    setNotifyPrefs({ enabled: true, onlyWhenHidden: false, escalateAfterMin: 0, waitBudgetMin: 0 });
    created = stubNotification().created;
    container = document.createElement("div");
    document.body.appendChild(container);
  });

  afterEach(async () => {
    await act(async () => { root?.unmount(); });
    root = null;
    container.remove();
    setNotifyPrefs({ enabled: false });
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const render = async (snapshots: GraphSnapshot[], onBudget: (key: string) => boolean = () => true) => {
    root ??= createRoot(container);
    await act(async () => { root!.render(createElement(Probe, { snapshots, onBudget })); });
  };
  const tick = async (ms = 60_000) => { await act(async () => { vi.advanceTimersByTime(ms); }); };

  it("pauses a waiting run once per wait, and again only after it stops needing the user", async () => {
    setNotifyPrefs({ waitBudgetMin: 10, escalateAfterMin: 0 });
    const onBudget = vi.fn(() => true);
    await render([snap("p/budget", { needYou: 1, userItems: [item("i1")] })], onBudget);
    await tick(9 * 60_000);
    expect(onBudget).not.toHaveBeenCalled();
    await tick(60_000);
    expect(onBudget).toHaveBeenCalledTimes(1);
    expect(onBudget).toHaveBeenCalledWith("p/budget");
    await tick(20 * 60_000);
    expect(onBudget).toHaveBeenCalledTimes(1);

    await render([snap("p/budget", { needYou: 0 })], onBudget);
    await render([snap("p/budget", { needYou: 1, userItems: [item("i1")] })], onBudget);
    await tick(10 * 60_000);
    expect(onBudget).toHaveBeenCalledTimes(2);
  });

  it("starts no waiting clock for a graph that is already paused", async () => {
    setNotifyPrefs({ waitBudgetMin: 10, escalateAfterMin: 0 });
    const onBudget = vi.fn(() => true);
    await render([snap("p/paused", { needYou: 1, status: "paused", userItems: [item("i1")] })], onBudget);
    await tick(60 * 60_000);
    expect(onBudget).not.toHaveBeenCalled();
  });

  it("retries the budget when the pause request fails", async () => {
    setNotifyPrefs({ waitBudgetMin: 10, escalateAfterMin: 0 });
    const onBudget = vi.fn(() => false);
    await render([snap("p/retry", { needYou: 1, userItems: [item("i1")] })], onBudget);
    await tick(10 * 60_000);
    expect(onBudget).toHaveBeenCalledTimes(1);
    await tick(60_000);
    expect(onBudget).toHaveBeenCalledTimes(2);
  });

  it("keeps the waiting clock across a remount, so a reload cannot escape the budget", async () => {
    setNotifyPrefs({ waitBudgetMin: 10, escalateAfterMin: 0 });
    const onBudget = vi.fn(() => true);
    await render([snap("p/remount", { needYou: 1, userItems: [item("i1")] })], onBudget);
    await tick(5 * 60_000);
    expect(onBudget).not.toHaveBeenCalled();

    await act(async () => { root!.unmount(); });
    root = null;
    container.remove();
    container = document.createElement("div");
    document.body.appendChild(container);
    await render([snap("p/remount", { needYou: 1, userItems: [item("i1")] })], onBudget);
    await tick(5 * 60_000);
    expect(onBudget).toHaveBeenCalledTimes(1);
  });

  it("escalates the same item id in two graphs separately", async () => {
    setNotifyPrefs({ escalateAfterMin: 5, waitBudgetMin: 0 });
    await render([]);
    await render([
      snap("p/one", { needYou: 1, userItems: [item("raise-x")] }),
      snap("p/two", { needYou: 1, userItems: [item("raise-x")] }),
    ]);
    await tick(5 * 60_000);
    const escalated = created.filter((n) => n.title.startsWith("Still waiting"));
    expect(escalated).toHaveLength(2);
  });

  it("releases a held event when its snooze is cleared", async () => {
    const snooze = new Date(Date.now() + 3_600_000).toISOString();
    await render([snap("p/hold", { status: "paused", snoozeUntil: snooze })]);
    await render([snap("p/hold", { status: "done", snoozeUntil: snooze })]);
    expect(heldCount()).toBe(1);
    await tick();
    expect(heldCount()).toBe(1);
    // "Wake now" clears the snooze: the next tick re-evaluates the queued event and releases it.
    await render([snap("p/hold", { status: "done", snoozeUntil: null })]);
    await tick();
    expect(heldCount()).toBe(0);
    expect(created.some((n) => n.title.includes("while you were away"))).toBe(true);
  });
});
