// @vitest-environment jsdom
// Regression: verifyModel was added to ROLES but only ROLES[2] was rendered, so the role was unreachable in the UI.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsDialog } from "./SettingsDialog.tsx";
import type { SettingsView } from "./settingsApi.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const model = { ref: "opencode/big", provider: "opencode", providerName: "OpenCode", id: "big", name: "Big", images: true };
const settingsView: SettingsView = {
  architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null,
  effective: { architectModel: null, defaultNodeModel: null, titleModel: null, subagentModel: null, verifyModel: null },
  modelsRefreshedAt: null, ready: true, customEndpoints: [],
};
const project = { id: "project-a", name: "Project A", path: "/home/user/a", isDefault: true, missing: false };

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

let root: Root | null = null;
let container: HTMLElement | null = null;
const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };

beforeEach(() => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/settings") return json(settingsView);
    if (url === "/api/models") return json([model]);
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

describe("SettingsDialog models tab", () => {
  it("renders every model role, including the browser verify model", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(SettingsDialog, { onClose: () => {}, initialTab: "models" })); await flush(); });
    const text = container!.textContent ?? "";
    for (const label of ["Default agent model", "Architect model", "Title model", "Browser verify model"]) {
      expect(text).toContain(label);
    }
  });
});
