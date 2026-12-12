// @vitest-environment jsdom
// Regression (Q-188): the tab search filters the tablist, so the panel must follow a tab
// that is still rendered instead of keeping the hidden active tab and a dangling
// aria-labelledby.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;
let storageRequests = 0;

const json = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body });

beforeEach(() => {
  storageRequests = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/settings") return json({ customEndpoints: [], effective: {} });
    if (url === "/api/settings/webhook") return json({ webhookConfigured: false });
    if (url === "/api/storage") {
      storageRequests++;
      return json({ bytes: { lanes: 0, uploads: 0, images: 0, checkpoints: 0, databases: 0, orphanedProjects: 0, total: 0 }, cleanup: [], removed: [], errors: [], graphs: [] });
    }
    return json([]);
  });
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

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

describe("SettingsDialog tab search", () => {
  it("loads storage usage only when the Storage tab is selected", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {}, initialTab: "models" })); await flush(); });
    expect(storageRequests).toBe(0);

    await act(async () => {
      const storageTab = [...container!.querySelectorAll('[role="tab"]')].find((tab) => tab.textContent === "Storage");
      (storageTab as HTMLElement).click();
      await flush();
    });
    expect(storageRequests).toBe(1);
  });

  it("moves the panel to the first visible tab and keeps aria-labelledby resolvable", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {} })); });
    await act(async () => { await flush(); });

    const input = container!.querySelector('input[aria-label="Search settings sections"]') as HTMLInputElement;
    // Bypass React's value tracker so the input event is seen as a change.
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "skills");
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });

    const tabs = [...container!.querySelectorAll('[role="tab"]')];
    expect(tabs.map((t) => t.textContent)).toEqual(["Skills"]);

    const panel = container!.querySelector("#settings-panel")!;
    const labelledBy = panel.getAttribute("aria-labelledby");
    expect(labelledBy).toBe("settings-tab-skills");
    expect(document.getElementById(labelledBy!)).toBe(tabs[0]);
    expect(tabs[0]!.getAttribute("aria-selected")).toBe("true");
    // Models/Skills stay mounted (hidden) off-tab, so assert on the wrappers, not DOM presence.
    const wrapperFor = (heading: string) =>
      [...panel.querySelectorAll(":scope > div")].find((d) => [...d.querySelectorAll("h3")].some((h) => h.textContent === heading));
    expect(wrapperFor("Skills")!.hasAttribute("hidden")).toBe(false);
    expect(wrapperFor("Models")!.hasAttribute("hidden")).toBe(true);
  });

  it("drops the tabpanel role when nothing matches instead of pointing at a missing tab", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {} })); });
    await act(async () => { await flush(); });

    const input = container!.querySelector('input[aria-label="Search settings sections"]') as HTMLInputElement;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "no such section");
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });

    expect(container!.querySelectorAll('[role="tab"]')).toHaveLength(0);
    const panel = container!.querySelector("#settings-panel")!;
    expect(panel.getAttribute("aria-labelledby")).toBeNull();
    expect(panel.getAttribute("role")).toBeNull();
  });
});
