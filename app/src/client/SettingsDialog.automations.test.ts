// @vitest-environment jsdom
// Regression: deleting the automation that is being edited must leave edit mode, or the form
// keeps showing its values and Save PUTs to a deleted id (Q-141).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutomationsTab } from "./SettingsDialog.tsx";
import type { AutomationRecord } from "../shared/automations.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const record = (id: string, name: string): AutomationRecord => ({
  id, name, projectId: "project-a", enabled: true,
  target: { kind: "graph", name: "my-graph" },
  schedule: { type: "interval", everyMinutes: 60 },
  nextRunAt: "2026-01-01T00:00:00.000Z", lastRunAt: null,
  runsToday: { date: "2026-01-01", count: 0 },
});

const routes: Record<string, () => unknown> = {
  "/api/projects/project-a/automations": () => [record("a1", "Nightly checks"), record("a2", "Weekly digest")],
  "/api/projects/project-a/automations/a1": () => ({ ok: true }),
  "/api/projects/project-a/library?kind=template": () => ({ items: [], blocked: [] }),
  "/api/projects/project-a/graphs": () => [{ name: "my-graph", goal: "", version: 1, status: "idle", counts: {} }],
};

let requests: { url: string; method: string }[] = [];
let root: Root | null = null;
let container: HTMLElement | null = null;

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

const button = (text: string, scope: ParentNode = container!) =>
  [...scope.querySelectorAll("button")].find((b) => b.textContent === text) as HTMLButtonElement | undefined;

beforeEach(() => {
  requests = [];
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    requests.push({ url, method });
    const route = Object.hasOwn(routes, url) ? routes[url] : undefined;
    const body = route ? route() : { errors: [`unexpected ${method} ${url}`] };
    return Promise.resolve({ ok: !!route, status: route ? 200 : 404, statusText: route ? "OK" : "Not Found", json: async () => body });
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

describe("AutomationsTab", () => {
  it("leaves edit mode when the automation being edited is deleted", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(AutomationsTab, { projectId: "project-a" })); });
    await act(async () => { await flush(); });

    const card = () => [...container!.querySelectorAll(".set-card")].find((c) => c.textContent?.includes("Nightly checks")) as HTMLElement;
    await act(async () => { button("Edit", card())!.click(); });

    const heading = () => container!.querySelector(".set-form h4")!;
    const submit = () => container!.querySelector(".set-form button[type=submit]") as HTMLButtonElement;
    expect(heading().textContent).toBe("Edit automation");
    expect(submit().textContent).toBe("Save automation");

    await act(async () => { button("Delete", card())!.click(); });
    await act(async () => { button("Delete", card())!.click(); });
    await act(async () => { await flush(); });

    expect(requests).toContainEqual({ url: "/api/projects/project-a/automations/a1", method: "DELETE" });
    expect(heading().textContent).toBe("New automation");
    expect(submit().textContent).toBe("Create automation");
    expect((container!.querySelector('input[aria-label="Automation name"]') as HTMLInputElement).value).toBe("");
  });
});
