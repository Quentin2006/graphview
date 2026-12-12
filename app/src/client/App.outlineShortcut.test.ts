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
const summaries = [{ name: "alpha", goal: "alpha", version: 1, status: "draft", counts: {}, needYou: 0 }];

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

const ctrlO = async (target: HTMLElement) => {
  const ev = new KeyboardEvent("keydown", { key: "o", ctrlKey: true, bubbles: true, cancelable: true });
  await act(async () => { target.dispatchEvent(ev); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return ev;
};
const outlineOpen = () => container!.querySelector("#graph-outline") !== null;

describe("App Ctrl+O outline shortcut", () => {
  it("toggles the outline from a non-editable target", async () => {
    await mountApp();
    expect(outlineOpen()).toBe(false);
    const ev = await ctrlO(container!);
    expect(ev.defaultPrevented).toBe(true);
    expect(outlineOpen()).toBe(true);
  });

  it("does not steal Ctrl+O (or preventDefault) inside input/textarea/select", async () => {
    await mountApp();
    for (const tag of ["input", "textarea", "select"]) {
      const el = document.createElement(tag);
      container!.appendChild(el);
      const ev = await ctrlO(el);
      expect(ev.defaultPrevented, tag).toBe(false);
      expect(outlineOpen(), tag).toBe(false);
      el.remove();
    }
  });
});
