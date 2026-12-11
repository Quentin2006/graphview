// @vitest-environment jsdom
// Regression (Q-134): every modal listens for Escape on window, so without a
// topmost check the first-mounted dialog (the connect sheet under Settings)
// would swallow Escape and close itself.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useEscapeClose } from "./modalEscape.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Modal({ onClose }: { onClose: () => void }) {
  useEscapeClose(onClose);
  return createElement("div");
}

let root: Root | null = null;
let container: HTMLElement;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container.remove();
});

const escape = () => new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });

describe("useEscapeClose", () => {
  it("closes only the topmost modal, whichever listener runs first", async () => {
    const lower = vi.fn();
    const upper = vi.fn();
    root = createRoot(container);
    // Lower mounts first, like the connect sheet opened before Settings.
    await act(async () => {
      root!.render(createElement("div", null, createElement(Modal, { onClose: lower }), createElement(Modal, { onClose: upper })));
    });

    await act(async () => { window.dispatchEvent(escape()); });
    expect(upper).toHaveBeenCalledTimes(1);
    expect(lower).not.toHaveBeenCalled();

    // Once the topmost closes, Escape reaches the dialog underneath again.
    await act(async () => { root!.render(createElement(Modal, { onClose: lower })); });
    await act(async () => { window.dispatchEvent(escape()); });
    expect(lower).toHaveBeenCalledTimes(1);
  });
});
