// @vitest-environment jsdom
// The node editor resolves the runtime like the engine: node -> graph -> settings -> pi.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GraphNodeEditor } from "./GraphNodeEditor.tsx";
import type { ProjectApi } from "./api.ts";
import type { Graph, GraphNode } from "../shared/types.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => { localStorage.clear(); });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

const node = (extra: Partial<GraphNode> = {}): GraphNode => ({
  id: "a", title: "A", prompt: "p", input: { files: [] }, output: { files: ["a.md"], summary: true }, ...extra,
});
const graph = (extra: Partial<Graph> = {}): Graph => ({ name: "g", goal: "goal", version: 1, nodes: [node()], edges: [], ...extra });

/** Render the editor; `defaultNodeRuntime` is what GET /settings answers. */
async function render(g: Graph, n: GraphNode, defaultNodeRuntime?: string) {
  vi.stubGlobal("fetch", async () => ({
    ok: true, status: 200, statusText: "OK",
    json: async () => ({ defaultNodeRuntime }),
  }));
  const saved: Graph[] = [];
  const client = {
    skills: async () => [],
    putGraph: async (_name: string, next: Graph) => { saved.push(next); return { graph: next, live: null }; },
  } as unknown as ProjectApi;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(GraphNodeEditor, {
      client, graph: g, node: n, models: [], onSaved: () => {}, onCancel: () => {}, graphKey: "p/g",
    }));
  });
  await act(async () => { await Promise.resolve(); }); // settings + skills effects settle
  const select = (label: string) => [...container!.querySelectorAll("label.f")].find((l) => l.textContent?.startsWith(label))?.querySelector("select") as HTMLSelectElement | null;
  const runtime = container!.querySelector('select[aria-label="Node runtime"]') as HTMLSelectElement;
  const save = async () => {
    const form = container!.querySelector("form.node-edit") as HTMLFormElement;
    await act(async () => { form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    const confirm = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Confirm save") as HTMLButtonElement;
    await act(async () => { confirm.click(); });
    return saved.at(-1)!;
  };
  return { runtime, isolation: () => select("Isolation"), save };
}

describe("GraphNodeEditor runtime resolution", () => {
  it("shows the graph's default and disables host isolation for it", async () => {
    const g = graph({ defaultRuntime: "codex" });
    const { runtime, isolation } = await render(g, node());
    expect(runtime.value).toBe("codex");
    expect(isolation()!.value).toBe("container");
    expect(isolation()!.disabled).toBe(true);
    expect(container!.querySelector('input[aria-label="Runtime model"]')).not.toBeNull();
    expect(container!.querySelector('button[aria-label="Node model"]')).toBeNull();
  });

  it("shows the settings default when neither the node nor the graph sets one", async () => {
    const { runtime } = await render(graph(), node(), "opencode");
    expect(runtime.value).toBe("opencode");
  });

  it("lets Pi override an external graph default instead of dropping the field", async () => {
    const g = graph({ defaultRuntime: "codex" });
    const { runtime, save } = await render(g, node({ isolation: "host" }));
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!;
      setter.call(runtime, "pi");
      runtime.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(runtime.value).toBe("pi");
    const saved = await save();
    expect(saved.nodes[0]!.runtime).toBe("pi");
  });

  it("drops host isolation when the effective runtime stays external", async () => {
    const g = graph({ defaultRuntime: "codex" });
    const { save } = await render(g, node({ isolation: "host" }));
    const saved = await save();
    expect(saved.nodes[0]!.isolation).toBeUndefined();
  });
});

// Merged from this branch's GraphNodeEditor.test.ts (same name modulo casing, which tsc rejects):
// the collector checkbox must name every settling outcome, needs-user included.
describe("GraphNodeEditor collector label", () => {
  it("names needs-user as a settling outcome", async () => {
    await render(graph(), node({ when: "settled" }));
    expect(container!.textContent).toContain("done, skipped, failed or needs-user");
  });
});
