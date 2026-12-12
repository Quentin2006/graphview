// @vitest-environment jsdom
// Regression Q-180: a failed graph-list load must leave the main pane's "Loading graphs…"
// state and offer a Retry, even though the transient header `error` strip expires.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const res = (body: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  statusText: init.statusText ?? "OK",
  json: async () => body,
}) as Response;

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/models") return res([]);
    if (url === "/api/projects") {
      return res([{ id: "p1", name: "Proj", path: "/home/user/proj", isDefault: true, missing: false }]);
    }
    if (url === "/api/projects/p1/graphs") {
      return res({ errors: ["boom"] }, { ok: false, status: 500, statusText: "Server Error" });
    }
    return res({});
  }));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

describe("main pane graph-list failure (Q-180)", () => {
  it("shows the error and a Retry instead of loading forever", async () => {
    root = createRoot(container!);
    await act(async () => { root!.render(createElement(App)); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });

    expect(container!.textContent).not.toContain("Loading graphs…");
    expect(container!.textContent).toContain("Could not load graphs");
    expect([...container!.querySelectorAll("button")].some((b) => b.textContent === "Retry")).toBe(true);
  });
});
