// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FleetInbox } from "./FleetInbox.tsx";
import type { FleetItem } from "../shared/fleetInbox.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

const items: FleetItem[] = [
  { id: "p/g/question/n/q1", kind: "question", projectId: "p1", projectName: "Alpha", graph: "g1", node: "n1", nodeTitle: "Ask", taskId: 7, inboxId: "q1", text: "Which db?", options: [{ id: "pg", label: "Postgres" }] },
  { id: "p/g/held/n/h1", kind: "held", projectId: "p1", projectName: "Alpha", graph: "g1", node: "n2", taskId: 3, text: "make deploy" },
  { id: "p/g/failed/n/f1", kind: "failed", projectId: "p2", projectName: "Beta", graph: "g2", node: "n3", taskId: null, text: "boom" },
  { id: "p/g/proposal/graph", kind: "proposal", projectId: "p2", projectName: "Beta", graph: "g2", taskId: null, text: "Architect proposal awaiting approval" },
];

const setup = async () => {
  const actions = {
    onAnswer: vi.fn(async () => {}), onDecideHeld: vi.fn(async () => {}),
    onRetry: vi.fn(async () => {}), onApprove: vi.fn(async () => {}),
    onDiscard: vi.fn(async () => {}), onOpen: vi.fn(() => {}), onClose: vi.fn(() => {}),
  };
  root = createRoot(container!);
  await act(async () => { root!.render(createElement(FleetInbox, { items, actions })); });
  return actions;
};

const button = (label: string) => [...container!.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
const key = async (k: string) => {
  await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })); });
};

beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null; container?.remove(); container = null;
});

describe("FleetInbox", () => {
  it("wires each inline action to its handler with the item's taskId/project", async () => {
    const actions = await setup();
    await act(async () => { button("Postgres")!.click(); });
    expect(actions.onAnswer).toHaveBeenCalledWith(expect.objectContaining({ taskId: 7, projectId: "p1" }), "pg");

    await act(async () => { button("Allow once")!.click(); });
    expect(actions.onDecideHeld).toHaveBeenCalledWith(expect.objectContaining({ taskId: 3 }), true);
    await act(async () => { button("Deny")!.click(); });
    expect(actions.onDecideHeld).toHaveBeenCalledWith(expect.objectContaining({ node: "n2" }), false);

    await act(async () => { button("Retry")!.click(); });
    expect(actions.onRetry).toHaveBeenCalledWith(expect.objectContaining({ projectId: "p2", node: "n3" }));

    await act(async () => { button("Approve")!.click(); });
    expect(actions.onApprove).toHaveBeenCalledWith(expect.objectContaining({ kind: "proposal", graph: "g2" }));
    await act(async () => { button("Discard")!.click(); });
    expect(actions.onDiscard).toHaveBeenCalledWith(expect.objectContaining({ kind: "proposal" }));
  });

  it("attention tour: j/k step with an n/N counter, Enter acts, typing does not navigate", async () => {
    const actions = await setup();
    await act(async () => { button("Attention tour")!.click(); });
    expect(container!.textContent).toContain("1/4");
    await key("j");
    expect(container!.textContent).toContain("2/4");
    await key("ArrowDown");
    await key("j"); // clamps at the end
    expect(container!.textContent).toContain("4/4");
    await key("k");
    expect(container!.textContent).toContain("3/4");
    // Enter on the failed item retries it.
    await key("Enter");
    expect(actions.onRetry).toHaveBeenCalledWith(expect.objectContaining({ node: "n3" }));
    // Keys typed into the answer input must not move the tour.
    await key("k"); // back to held item (2/4); its row has no input, so step to question next
    await key("k");
    expect(container!.textContent).toContain("1/4");
    const input = container!.querySelector<HTMLInputElement>("input[aria-label^='Answer']");
    expect(input).toBeTruthy();
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "j", bubbles: true }));
    });
    expect(container!.textContent).toContain("1/4");
  });

  it("Enter acts on the tour item even when a non-item button has focus; item buttons keep native Enter", async () => {
    const actions = await setup();
    await act(async () => { button("Attention tour")!.click(); });
    await key("j"); // held item (2/4)
    // Real-use case review flagged: focus is on the "Exit tour" toggle (clicked), not the document.
    await act(async () => { (button("Exit tour") as HTMLButtonElement).focus(); });
    expect(document.activeElement).toBe(button("Exit tour"));
    await act(async () => {
      button("Exit tour")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(actions.onDecideHeld).toHaveBeenCalledWith(expect.objectContaining({ taskId: 3 }), true);
    expect(container!.textContent).toContain("2/4"); // tour did not toggle off
    // A button inside the current item still owns its Enter (native click), so no double primary act.
    await act(async () => { (button("Deny") as HTMLButtonElement).focus(); });
    await act(async () => {
      button("Deny")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(actions.onDecideHeld).toHaveBeenCalledTimes(1);
  });

  it("focuses the dialog on open, closes on Escape from outside, and restores focus on close", async () => {
    const outside = document.createElement("button");
    outside.textContent = "Needs you (header)";
    document.body.appendChild(outside);
    outside.focus();
    const actions = await setup();
    const dialog = container!.querySelector(".fleet-dialog");
    expect(document.activeElement).toBe(dialog);
    await act(async () => {
      outside.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(actions.onClose).toHaveBeenCalledTimes(1);
    await act(async () => { root!.unmount(); });
    root = null; // afterEach must not unmount twice
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });
});
