// @vitest-environment jsdom
// Boot precedence: launch deep link -> last opened project/graph -> default project.
// App reads the launch deep link once at import time, so each test re-imports it after setting the URL.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const res = (body: unknown) => ({ ok: true, status: 200, statusText: "OK", json: async () => body }) as Response;
const PROJECTS = [
  { id: "pdef", name: "Default", path: "/home/user/default", isDefault: true, missing: false },
  { id: "plast", name: "Last", path: "/home/user/last", isDefault: false, missing: false },
];

let container: HTMLElement | null = null;
let unmount: (() => Promise<void>) | null = null;
const graphFetches: string[] = [];

const render = async () => {
  vi.resetModules();
  const { createElement, act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { App } = await import("./App.tsx");
  const root = createRoot(container!);
  unmount = async () => { await act(async () => { root.unmount(); }); };
  await act(async () => { root.render(createElement(App)); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
};

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  localStorage.clear();
  graphFetches.length = 0;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("EventSource", class {
    readyState = 1; onerror: (() => void) | null = null; onmessage: (() => void) | null = null;
    constructor(_url: string) {}
    addEventListener() {} removeEventListener() {} close() {}
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/models") return res([]);
    if (url === "/api/projects") return res(PROJECTS);
    const m = /^\/api\/projects\/([^/]+)\/graphs\/([^/?]+)$/.exec(url);
    if (m) { graphFetches.push(`${m[1]}/${m[2]}`); return res({ graph: { name: m[2], goal: "g", nodes: [], edges: [] }, live: null }); }
    if (/^\/api\/projects\/[^/]+\/graphs$/.test(url)) return res([{ name: "existing", goal: "g", counts: {}, needYou: 0 }]);
    return res({});
  }));
});

afterEach(async () => {
  await unmount?.();
  unmount = null;
  container?.remove();
  container = null;
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.unstubAllGlobals();
});

describe("boot project precedence", () => {
  it("restores the last opened project and graph over the default project", async () => {
    localStorage.setItem("graphview:current", JSON.stringify({ projectId: "plast", name: "old-graph" }));
    await render();
    expect(graphFetches).toContain("plast/old-graph");
  });

  it("lets a launch deep link win, keeping its graph when it names no project", async () => {
    localStorage.setItem("graphview:current", JSON.stringify({ projectId: "plast", name: "old-graph" }));
    window.history.replaceState(null, "", "/?graph=linked-graph");
    try {
      await render();
      expect(graphFetches).toContain("plast/linked-graph");
      expect(graphFetches).not.toContain("plast/old-graph");
    } finally { window.history.replaceState(null, "", "/"); }
  });

  it("does not carry another project's saved graph into a project-only deep link", async () => {
    localStorage.setItem("graphview:current", JSON.stringify({ projectId: "plast", name: "old-graph" }));
    window.history.replaceState(null, "", "/?project=pdef");
    try {
      await render();
      expect(graphFetches).not.toContain("pdef/old-graph");
      expect(graphFetches).not.toContain("plast/old-graph");
      expect(graphFetches.length).toBeGreaterThan(0);
      expect(graphFetches.every((k) => k.startsWith("pdef/"))).toBe(true);
    } finally { window.history.replaceState(null, "", "/"); }
  });

  it("falls back to the default project when nothing was saved", async () => {
    await render();
    expect(graphFetches.length).toBeGreaterThan(0);
    expect(graphFetches.every((k) => k.startsWith("pdef/"))).toBe(true);
  });
});
