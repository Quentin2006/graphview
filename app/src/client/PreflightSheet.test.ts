// @vitest-environment jsdom
// A4: a refused Run start shows every preflight finding with its fix, and its action
// buttons deep-link into the matching Settings tab.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PreflightSheet } from "./App.tsx";
import type { PreflightFinding } from "../shared/runstate.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
});

const findings: PreflightFinding[] = [
  { id: "mount-0", level: "block", title: 'Unsafe mount on node "a"', detail: "The graph declares an unsafe mount: is the home directory.", fix: "Edit the node's mounts." },
  { id: "model-0", level: "warn", title: "A node's model cannot start", detail: 'Node "a" cannot start: no model.', action: "models" },
];

describe("PreflightSheet", () => {
  it("lists every finding with its fix and opens the matching Settings tab", async () => {
    const onClose = vi.fn();
    const onOpenSettings = vi.fn();
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(PreflightSheet, { findings, onClose, onOpenSettings })); });

    expect(container!.textContent).toContain("Unsafe mount on node");
    expect(container!.textContent).toContain("Edit the node's mounts.");
    expect(container!.textContent).toContain("A node's model cannot start");

    const settings = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Settings → Models")!;
    await act(async () => { settings.click(); });
    expect(onOpenSettings).toHaveBeenCalledWith("models");
    expect(onClose).toHaveBeenCalled();
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(PreflightSheet, { findings, onClose, onOpenSettings: () => {} })); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalled();
  });
});
