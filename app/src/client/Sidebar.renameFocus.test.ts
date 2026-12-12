// @vitest-environment jsdom
// Regression (Q-140): the rename input commits on blur. When the blur comes from
// clicking another control (the search field), focus must stay there instead of
// being pulled back to the graph row; keyboard commit still returns it.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar, type SidebarProps } from "./Sidebar.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
let rafs: FrameRequestCallback[] = [];

const props = (): SidebarProps => ({
  projects: [{ id: "/home/user/proj", name: "proj", path: "/home/user/proj", isDefault: true, missing: false }],
  graphsByProject: {
    "/home/user/proj": [{ name: "demo-graph", goal: "Demo", version: 1, status: "running", counts: {}, needYou: 0 }],
  },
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
  notifications: { entries: [], unread: 0, onRead: vi.fn(), onClear: vi.fn(), onOpen: vi.fn() },
});

const click = async (el: Element) => {
  await act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
};

const flushRafs = async () => {
  await act(async () => { rafs.splice(0).forEach((cb) => cb(0)); });
};

const startRename = async () => {
  await click(container!.querySelector('button[aria-label="More actions for Demo graph"]')!);
  await click(container!.querySelector('button[aria-label="Rename graph Demo graph"]')!);
  const input = container!.querySelector<HTMLInputElement>('input[aria-label="Rename graph Demo graph"]')!;
  await act(async () => { input.focus(); });
  return input;
};

beforeEach(() => {
  rafs = [];
  vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => rafs.push(cb));
  container = document.createElement("div");
  container.innerHTML = `<div id="react-root"></div>`;
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
});

describe("rename input focus (Q-140)", () => {
  it("keeps focus on the control clicked during blur instead of stealing it back", async () => {
    root = createRoot(container!.querySelector("#react-root")!);
    await act(async () => { root!.render(createElement(Sidebar, props())); });
    await startRename();

    const search = container!.querySelector<HTMLInputElement>('input[aria-label="Search graphs across all projects"]')!;
    await act(async () => { search.focus(); });
    await flushRafs();

    expect(document.activeElement).toBe(search);
  });

  it("returns focus to the row when the rename is committed from the keyboard", async () => {
    root = createRoot(container!.querySelector("#react-root")!);
    await act(async () => { root!.render(createElement(Sidebar, props())); });
    const input = await startRename();

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flushRafs();

    expect(document.activeElement).toBe(container!.querySelector('[role="button"][aria-label="Demo graph"]'));
  });
});
