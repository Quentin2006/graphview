// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ArchItem } from "../shared/arch.ts";
import { Conversation } from "./Panels.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};

const items: ArchItem[] = [{ id: "u1", kind: "user", text: "hello world" }];
let root: Root;
let host: HTMLDivElement;

const render = async (visible: boolean, convItems: ArchItem[] = items) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root.render(createElement(Conversation, { items: convItems, locals: [], uploadUrl: () => "", visible }));
  });
};
const press = async (target: EventTarget, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  await act(async () => { target.dispatchEvent(event); });
  return event;
};
const findInput = () => host.querySelector<HTMLInputElement>('input[aria-label="Find in conversation"]');

beforeEach(() => { document.body.innerHTML = ""; });
afterEach(async () => { await act(async () => root.unmount()); });

describe("conversation find shortcut", () => {
  it("opens from body focus (the normal reading state) and focuses the input", async () => {
    await render(true);
    expect(document.activeElement).toBe(document.body);
    await press(document, { key: "f", ctrlKey: true });
    expect(findInput()).not.toBeNull();
    expect(document.activeElement).toBe(findInput());
  });

  it("ignores the hidden conversation and editable fields", async () => {
    await render(false);
    await press(document, { key: "f", ctrlKey: true });
    expect(findInput()).toBeNull();
    await act(async () => root.unmount());

    await render(true);
    const textarea = document.createElement("textarea");
    document.body.append(textarea);
    textarea.focus();
    await press(textarea, { key: "f", ctrlKey: true });
    expect(findInput()).toBeNull();
  });

  it("leaves the browser find alone when the conversation has no blocks", async () => {
    await render(true, []);
    const event = await press(document, { key: "f", ctrlKey: true });
    expect(event.defaultPrevented).toBe(false);
    expect(findInput()).toBeNull();
  });

  it("closes on Escape from the toolbar buttons, not only the input", async () => {
    await render(true);
    await press(document, { key: "f", metaKey: true });
    const next = host.querySelector<HTMLButtonElement>('button[aria-label="Next match"]')!;
    next.focus();
    await press(next, { key: "Escape" });
    expect(findInput()).toBeNull();
  });
});
