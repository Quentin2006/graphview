// @vitest-environment jsdom
// Regression Q-131: clicking "Open" on a non-3000 listener must embed that port's host mapping.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContainerView } from "./ContainerView.tsx";
import type { GraphNode } from "../shared/types.ts";
import type { LiveNode } from "../shared/runstate.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const inspection = {
  name: "gv-abc12345-graph-lane", status: "running", image: "graphview-test",
  labels: {}, processes: [],
  listening: [
    { port: 3000, address: "*", process: "node", reachable: true },
    { port: 8080, address: "*", process: "python", reachable: true },
  ],
  published: [
    { containerPort: 3000, hostPort: 3001, hostIp: "127.0.0.1" },
    { containerPort: 8080, hostPort: 40000, hostIp: "127.0.0.1" },
  ],
};

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("fetch", async () => ({
    ok: true, status: 200, statusText: "OK",
    json: async () => ({ container: inspection }),
  }));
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

describe("ContainerView browser", () => {
  it("opens the clicked container port, not the default 3000 mapping", async () => {
    root = createRoot(container!);
    const node = { id: "n1", title: "N1", prompt: "", input: { kind: "none" }, output: { kind: "none" } } as unknown as GraphNode;
    const live = { status: "running", conversationId: null, lane: "lane1" } as unknown as LiveNode;
    await act(async () => {
      root!.render(createElement(ContainerView, {
        client: { uploadUrl: (p: string) => `/api/projects/p1/uploads/${p}` },
        graph: "g1", node, live, visible: true,
      }));
    });
    await act(async () => { await Promise.resolve(); });

    const openButtons = [...container!.querySelectorAll("button")].filter((b) => b.textContent === "Open");
    expect(openButtons).toHaveLength(2);
    await act(async () => { openButtons[1]!.click(); });

    const iframe = container!.querySelector("iframe");
    expect(iframe?.getAttribute("src")).toBe("http://127.0.0.1:40000/");
  });
});
