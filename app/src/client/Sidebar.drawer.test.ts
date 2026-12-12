// @vitest-environment jsdom
// Regression (Q-100): opening the phone sidebar drawer must move focus into
// the drawer, make the page behind the scrim inert, trap Tab inside, and
// restore focus to the opener on close.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Sidebar, type SidebarProps } from "./Sidebar.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

const props = (drawerOpen: boolean): SidebarProps => ({
  drawer: true,
  drawerOpen,
  onClose: vi.fn(),
  projects: [],
  graphsByProject: {},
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

beforeEach(() => {
  // jsdom has no layout, so checkVisibility would report everything hidden.
  HTMLElement.prototype.checkVisibility = () => true;
  container = document.createElement("div");
  container.innerHTML = `<button type="button" id="opener">Open sidebar</button><div class="maincol"><button type="button" id="bg">Background</button></div><div id="react-root"></div>`;
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
});

describe("phone drawer focus management (Q-100)", () => {
  it("focuses the close button, inerts the background, traps Tab, and restores focus on close", async () => {
    const opener = container!.querySelector<HTMLButtonElement>("#opener")!;
    const bg = container!.querySelector<HTMLElement>(".maincol")!;
    opener.focus();

    root = createRoot(container!.querySelector("#react-root")!);
    await act(async () => { root!.render(createElement(Sidebar, props(false))); });
    expect(document.activeElement).toBe(opener);
    expect(bg.inert).toBeFalsy();

    await act(async () => { root!.render(createElement(Sidebar, props(true))); });
    const close = container!.querySelector<HTMLButtonElement>(".drawer-close")!;
    expect(bg.inert).toBe(true);
    expect(document.activeElement).toBe(close);

    // Tab on the last focusable control in the drawer wraps to the first, never to the background.
    const focusables = [...container!.querySelectorAll<HTMLElement>("#inbox button:not(:disabled), #inbox input:not(:disabled)")];
    const last = focusables[focusables.length - 1]!;
    await act(async () => {
      last.focus();
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    });
    expect(focusables[0]).toBeDefined();
    expect(document.activeElement).toBe(focusables[0]);
    expect(bg.contains(document.activeElement)).toBe(false);

    // Closing removes inert and returns focus to the opener (menu button).
    await act(async () => { root!.render(createElement(Sidebar, props(false))); });
    expect(bg.inert).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it("keeps focus in the drawer search field when App re-renders with a fresh onClose", async () => {
    root = createRoot(container!.querySelector("#react-root")!);
    await act(async () => { root!.render(createElement(Sidebar, props(true))); });
    const search = container!.querySelector<HTMLInputElement>('input[aria-label="Search graphs across all projects"]')!;
    await act(async () => { search.focus(); });
    expect(document.activeElement).toBe(search);

    // App passes onClose as a new inline arrow on every render. A re-render (here: the
    // controlled query updating) must not re-run the drawer effect and pull focus back
    // to the close button, or typing loses focus after one character.
    await act(async () => { root!.render(createElement(Sidebar, { ...props(true), query: "a" })); });
    expect(document.activeElement).toBe(search);

    await act(async () => {
      search.value = "ab";
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(document.activeElement).toBe(search);
  });
});
