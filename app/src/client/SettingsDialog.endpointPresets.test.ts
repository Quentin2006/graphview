// @vitest-environment jsdom
// Regression (H5 review): a local server preset overwrites name, URL and keyless mode, so it must
// not be offered once the form is bound to an endpoint (editing, or after Save & test creates one),
// and it must clear a typed API key draft.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body });

const endpoint = {
  id: "loopback", name: "Loopback", baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions",
  keyless: true, models: [{ id: "local/alpha" }], hasKey: false,
};

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/settings") return json({ customEndpoints: [endpoint], effective: {} });
    if (url === "/api/settings/webhook") return json({ webhookConfigured: false });
    if (url === "/api/endpoints" && init?.method === "POST") return json({ ...endpoint, id: "created", name: "Ollama", baseUrl: "http://localhost:11434/v1" });
    if (url === "/api/endpoints/created/test") return json({ ok: true, message: "Works" });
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
const button = (text: string) => [...container!.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement | undefined;
const click = async (el: HTMLElement | undefined) => { await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); await flush(); }); };
const type = async (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); await flush(); });
};

const render = async () => {
  root = createRoot(container!);
  await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {} })); });
  await act(async () => { await flush(); });
};

describe("endpoint local server presets", () => {
  it("hides the preset row when editing an existing endpoint", async () => {
    await render();
    await click(button("Edit"));
    expect(container!.querySelector("form.set-form h3")!.textContent).toBe("Edit Loopback");
    expect(button("Ollama")).toBeUndefined();
    expect((container!.querySelector('input[placeholder="LM Studio"]') as HTMLInputElement).value).toBe("Loopback");
  });

  it("hides the preset row after Save & test creates the endpoint", async () => {
    await render();
    await click(button("Add endpoint"));
    await click(button("Ollama"));
    await type(container!.querySelector('input[aria-label="Model id"]') as HTMLInputElement, "llama3");
    await click(button("Save & test"));
    expect(button("Ollama")).toBeUndefined();
  });

  it("clears a typed API key draft when a preset is applied", async () => {
    await render();
    await click(button("Add endpoint"));
    const key = container!.querySelector('input[aria-label="API key"]') as HTMLInputElement;
    await type(key, "sk-draft");
    expect(key.value).toBe("sk-draft");
    await click(button("Ollama"));
    expect((container!.querySelector('input[aria-label="API key"]') as HTMLInputElement).value).toBe("");
    expect((container!.querySelector('input[placeholder="LM Studio"]') as HTMLInputElement).value).toBe("Ollama");
  });
});
