// @vitest-environment jsdom
// Regression: switching Settings tabs must not unmount the Models/Skills forms and drop
// an in-progress endpoint or skill draft (Q-136).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog.tsx";
import type { SettingsView } from "./settingsApi.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const endpoint = {
  id: "local", name: "Local", baseUrl: "http://localhost:1234/v1", api: "openai-completions" as const,
  models: [{ id: "m1" }], hasKey: false,
};
const settingsView: SettingsView = {
  architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null,
  effective: { architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null },
  modelsRefreshedAt: null, ready: false, customEndpoints: [endpoint],
};
const project = { id: "project-a", name: "Project A", path: "/home/user/a", isDefault: true, missing: false };

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

let root: Root | null = null;
let container: HTMLElement | null = null;

const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

const click = async (el: Element | null | undefined) => {
  if (!el) throw new Error("element to click not found");
  await act(async () => { (el as HTMLElement).click(); await flush(); });
};

const typeInto = async (input: HTMLInputElement, value: string) => {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setValue.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await flush();
  });
};

const tab = (label: string) =>
  [...container!.querySelectorAll('[role="tab"]')].find((b) => b.textContent === label);
const button = (label: string) =>
  [...container!.querySelectorAll("button")].find((b) => b.textContent === label);

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/settings") return json(settingsView);
    if (url === "/api/models") return json([]);
    if (url === "/api/settings/webhook") return json({ webhookConfigured: false });
    if (url === "/api/providers") return json([]);
    if (url === "/api/projects") return json([project]);
    if (url === "/api/global/skills") return json([]);
    if (url.endsWith("/skills/project")) return json([]);
    return json({});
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

describe("SettingsDialog tab switching keeps form drafts", () => {
  it("keeps an edited endpoint's base URL when leaving and returning to Models", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {}, initialTab: "models" })); await flush(); });

    await click(button("Edit"));
    const baseUrl = container!.querySelector<HTMLInputElement>('input[placeholder="http://localhost:1234/v1"]');
    expect(baseUrl).not.toBeNull();
    await typeInto(baseUrl!, "http://localhost:9999/v1");

    await click(tab("Run limits"));
    await click(tab("Models"));

    const after = container!.querySelector<HTMLInputElement>('input[placeholder="http://localhost:1234/v1"]');
    expect(after).not.toBeNull();
    expect(after!.value).toBe("http://localhost:9999/v1");
  });

  it("keeps a new skill's typed name when leaving and returning to Skills", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {}, initialTab: "skills" })); await flush(); });

    await click(button("New skill"));
    const name = container!.querySelector<HTMLInputElement>('input[aria-label="Skill name"]');
    expect(name).not.toBeNull();
    await typeInto(name!, "draft-skill");

    await click(tab("Run limits"));
    await click(tab("Skills"));

    const after = container!.querySelector<HTMLInputElement>('input[aria-label="Skill name"]');
    expect(after).not.toBeNull();
    expect(after!.value).toBe("draft-skill");
  });
});
