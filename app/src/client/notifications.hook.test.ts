// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type GraphSnapshot, setNotifyPrefs, useNotifier } from "./notifications.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Probe({ snapshots, onBudget }: { snapshots: GraphSnapshot[]; onBudget: (key: string) => void }) {
  useNotifier(snapshots, () => {}, onBudget);
  return null;
}

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  container?.remove();
  root = null;
  container = null;
  vi.useRealTimers();
});

const render = async (snapshots: GraphSnapshot[], onBudget: (key: string) => void) => {
  await act(async () => { root!.render(createElement(Probe, { snapshots, onBudget })); });
};

describe("useNotifier waiting budget", () => {
  it("hands a run to onWaitBudget once per wait, and re-arms after it is answered", async () => {
    setNotifyPrefs({ waitBudgetMin: 5 });
    const onBudget = vi.fn();
    const waiting: GraphSnapshot = { key: "p/a", name: "a", status: "running", needYou: 1, failed: 0 };

    await render([waiting], onBudget);
    await act(async () => { vi.advanceTimersByTime(4 * 60_000); });
    expect(onBudget).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(2 * 60_000); });
    expect(onBudget).toHaveBeenCalledTimes(1);
    expect(onBudget).toHaveBeenCalledWith("p/a");
    // The budget fires once: no repeat while the same run keeps waiting.
    await act(async () => { vi.advanceTimersByTime(10 * 60_000); });
    expect(onBudget).toHaveBeenCalledTimes(1);

    // Answered, then it needs the user again: a fresh budget.
    await render([{ ...waiting, needYou: 0 }], onBudget);
    await render([waiting], onBudget);
    await act(async () => { vi.advanceTimersByTime(5 * 60_000); });
    expect(onBudget).toHaveBeenCalledTimes(2);
  });
});
