// @vitest-environment jsdom
// Regression (Q-140): committing a rename on blur (the user clicked another
// control) must not pull focus back to the graph row. Keyboard commit/cancel
// still returns focus to the row.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar, type SidebarProps } from "./Sidebar.tsx";
import type { GraphSummary } from "./api.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const graph: GraphSummary = {
  name: "alpha", title: "Alpha", goal: "", version: 1, status: "draft", counts: {}, needYou: 0, draft: true,
};

const props = (): SidebarProps => ({
  projects: [{ id: "p1", name: "Proj", path: "/home/user/proj", isDefault: true, missing: false }],
  graphsByProject: { p1: [graph] },
  query: "",
  onQueryChange: vi.fn(),
  current: null,
  onOpen: vi.fn(),
  onProjectAdded: vi.fn(),
  onProjectRemoved: vi.fn(),
  onGraphDeleted: vi.fn(),
  onNewGraph: vi.fn(),
  onGraphStatusChanged: vi.fn(),
  activity: null,
  collapsed: false,
  onToggleCollapsed: vi.fn(),
  railAlert: null,
  onOpenSettings: vi.fn(),
  notify: { state: "off", hint: "", onToggle: vi.fn() },
});

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  // Run rAF synchronously so a scheduled refocus lands before the assertion.
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => { cb(0); return 0; });
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

const click = async (el: Element) => { await act(async () => { (el as HTMLElement).click(); }); };

async function startRename(): Promise<HTMLInputElement> {
  root = createRoot(container!);
  await act(async () => { root!.render(createElement(Sidebar, props())); });
  await click(container!.querySelector('button[aria-label="More actions for Alpha"]')!);
  await click(container!.querySelector('button[aria-label="Rename graph Alpha"]')!);
  const input = container!.querySelector<HTMLInputElement>('input[aria-label="Rename graph Alpha"]')!;
  expect(input).toBeTruthy();
  await act(async () => { input.focus(); });
  expect(document.activeElement).toBe(input);
  return input;
}

describe("rename focus handling (Q-140)", () => {
  it("keeps focus on the control clicked while renaming", async () => {
    await startRename();
    const search = container!.querySelector<HTMLInputElement>('input[aria-label="Search graphs across all projects"]')!;
    await act(async () => { search.focus(); });
    expect(document.activeElement).toBe(search);
  });

  it("returns focus to the row on keyboard commit", async () => {
    const input = await startRename();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    const row = container!.querySelector<HTMLElement>('.trow[aria-label="Alpha"]')!;
    expect(document.activeElement).toBe(row);
  });
});
