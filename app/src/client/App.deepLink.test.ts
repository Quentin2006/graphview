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

const panelNodeTitle = () => container!.querySelector("#panel-node h2")?.textContent;
const nodeTabSelected = () => container!.querySelector("#panel-tab-node")?.getAttribute("aria-selected");

describe("App deep-link history", () => {
  it("keeps the canvas rendered when Back changes node selection within the same graph", async () => {
    await mountApp();
    expect(container!.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0);

    window.history.pushState(null, "", "/p/p1/g/alpha/n/b?tab=node");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    expect(container!.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0);
    expect(window.location.pathname).toBe("/p/p1/g/alpha/n/b");
    // The popped selection itself, not just the URL/canvas: node b's panel on the Node tab.
    expect(panelNodeTitle()).toBe("Node b");
    expect(nodeTabSelected()).toBe("true");
    expect(container!.querySelector("#panel-node")?.hasAttribute("hidden")).toBe(false);
  });

  it("does not re-apply a popped same-graph selection after the user picks another node and data reloads", async () => {
    await mountApp();
    window.history.pushState(null, "", "/p/p1/g/alpha/n/b?tab=node");
    await act(async () => { window.dispatchEvent(new PopStateEvent("popstate")); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(panelNodeTitle()).toBe("Node b");

    // User selects node a on the canvas (Enter on the focused React Flow node).
    const nodeA = [...container!.querySelectorAll<HTMLElement>(".react-flow__node")].find((el) => el.dataset.id === "a");
    expect(nodeA, container!.innerHTML.slice(0, 500)).toBeTruthy();
    await act(async () => { nodeA!.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(panelNodeTitle()).toBe("Node a");
    expect(nodeTabSelected()).toBe("true");

    // Reopening alpha reloads its data, which re-runs the selection-restore effect.
    const clickRow = async (label: string) => {
      const row = [...container!.querySelectorAll<HTMLElement>(".trow")].find((el) => el.textContent?.toLowerCase().includes(label));
      expect(row, container!.textContent ?? "").toBeTruthy();
      await act(async () => { row!.click(); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    };
    await clickRow("beta");
    await clickRow("alpha");

    // Still the user's newer selection (saved for alpha), not the popped node b.
    expect(container!.querySelectorAll(".react-flow__node").length).toBeGreaterThan(0);
    expect(panelNodeTitle()).toBe("Node a");
    expect(nodeTabSelected()).toBe("true");
    expect(window.location.pathname).toBe("/p/p1/g/alpha/n/a");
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

  it("restores the saved graph when the launch URL names only a project", async () => {
    // The app itself rewrites the URL to /p/<project> when no graph is open, so
    // reloading that URL must not discard the graph saved in localStorage.
    localStorage.setItem("graphview:current", JSON.stringify({ projectId: "p1", name: "beta" }));
    window.history.replaceState(null, "", "/p/p1");
    vi.resetModules();
    const fresh = await import("./App.tsx");
    const { act: freshAct } = await import("react");
    const { createRoot: freshCreateRoot } = await import("react-dom/client");
    root = freshCreateRoot(container!);
    await freshAct(async () => { root!.render(createElement(fresh.App)); });
    await freshAct(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

    const nodeIds = [...container!.querySelectorAll<HTMLElement>(".react-flow__node")].map((el) => el.dataset.id);
    expect(nodeIds).toContain("b1"); // beta's node, not the auto-opened first graph (alpha)
    expect(window.location.pathname).toBe("/p/p1/g/beta");
    expect(JSON.parse(localStorage.getItem("graphview:current")!)).toEqual({ projectId: "p1", name: "beta" });

    await freshAct(async () => { root?.unmount(); });
    root = null;
  });
});
