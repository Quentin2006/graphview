// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const res = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body }) as Response;
const graph = (name: string, ids: string[]) => ({
  graph: {
    name, goal: name, version: 1,
    nodes: ids.map((id) => ({ id, title: `Node ${id}`, prompt: "", input: { files: [] }, output: { files: [], summary: true as const } })),
    edges: [],
  },
});
const summaries = ["alpha", "beta"].map((name) => ({
  name, goal: name, version: 1, status: "draft", counts: {}, needYou: 0,
}));

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, "", "/");
  localStorage.setItem("graphview:current", JSON.stringify({ projectId: "p1", name: "alpha" }));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("EventSource", class { addEventListener() {} close() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/models") return res([]);
    if (url === "/api/projects") return res([{ id: "p1", name: "Project", path: "/home/user/project", isDefault: true, missing: false }]);
    if (url === "/api/projects/p1/graphs") return res(summaries);
    if (url === "/api/projects/p1/graphs/alpha") return res(graph("alpha", ["a", "b"]));
    if (url === "/api/projects/p1/graphs/beta") return res(graph("beta", ["b1"]));
    return res({});
  }));
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function mountApp() {
  root = createRoot(container!);
  await act(async () => { root!.render(createElement(App)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

describe("App deep-link history", () => {
  it("keeps the canvas rendered when Back changes node selection within the same graph", async () => {
    await mountApp();
    expect(container!.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0);

    window.history.pushState(null, "", "/p/p1/g/alpha/n/b?tab=node");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(container!.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe("/p/p1/g/alpha/n/b");
  });

  it("creates one history entry when opening a graph with a saved node selection", async () => {
    localStorage.setItem("graphview:draft:selected:p1/beta", JSON.stringify({ id: "b1" }));
    const push = vi.spyOn(window.history, "pushState");
    await mountApp();
    push.mockClear();

    const betaRow = [...container!.querySelectorAll<HTMLElement>(".trow")].find((el) => el.textContent?.toLowerCase().includes("beta"));
    expect(betaRow, container!.textContent ?? "").toBeTruthy();
    await act(async () => { betaRow!.click(); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(push).toHaveBeenCalledTimes(1);
    expect(window.location.pathname).toBe("/p/p1/g/beta/n/b1");
  });
});
