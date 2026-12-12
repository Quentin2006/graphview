// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { buildOutlineTree, flattenOutline, GraphOutline, outlineKey } from "./GraphOutline.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const node = (id: string, title: string, extra: Partial<GraphNode> = {}): GraphNode =>
  ({ id, title, prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...extra }) as GraphNode;

const childGraph: Graph = {
  name: "inner", goal: "", version: 1,
  nodes: [node("leaf-b", "Leaf B"), node("leaf-a", "Leaf A")],
  edges: [{ from: "leaf-a", to: "leaf-b", label: "handoff" }],
};
const graph: Graph = {
  name: "g", goal: "", version: 1,
  nodes: [
    node("review", "Review"),
    node("build", "Build"),
    node("plan", "Plan"),
    node("sub", "Bundle", { kind: "subgraph", subgraph: { graph: childGraph, exits: [{ node: "leaf-b" }] } }),
  ],
  edges: [
    { from: "plan", to: "build", label: "plan.md" },
    { from: "build", to: "sub", label: "bundle" },
    { from: "sub", to: "review", label: "result" },
  ],
};

describe("buildOutlineTree", () => {
  it("lists nodes in topological order with kind, status and dependencies", () => {
    const tree = buildOutlineTree(graph, { plan: "done", build: "running" });
    expect(tree.map((n) => n.key)).toEqual(["plan", "build", "sub", "review"]);
    expect(tree[0]).toMatchObject({ title: "Plan", kind: "Agent", statusLabel: "done", deps: [] });
    expect(tree[1]).toMatchObject({ statusLabel: "running", deps: ["Plan"] });
    expect(tree[3]!.deps).toEqual(["Bundle"]);
    expect(tree[1]!.label).toContain("after Plan");
  });

  it("nests subgraph children under their parent with their own statuses and root id", () => {
    const tree = buildOutlineTree(graph, { "sub--leaf-a": "done", "sub--leaf-b": "failed" });
    const sub = tree.find((n) => n.key === "sub")!;
    expect(sub.children.map((c) => c.key)).toEqual(["sub--leaf-a", "sub--leaf-b"]); // topo inside the child graph
    expect(sub.children[0]).toMatchObject({ level: 2, rootId: "sub", statusLabel: "done", deps: [] });
    expect(sub.children[1]).toMatchObject({ statusLabel: "failed", deps: ["Leaf A"] });
  });

  it("shows attention as the display status; loop edges are not dependencies", () => {
    const loopGraph: Graph = {
      name: "loop", goal: "", version: 1,
      nodes: [node("work", "Work"), node("check", "Check", {
        kind: "condition",
        condition: { routes: [{ name: "again", description: "redo" }, { name: "ok", description: "done" }] },
      })],
      edges: [
        { from: "work", to: "check", label: "out" },
        { from: "check", to: "work", label: "again", route: "again" },
      ],
    };
    const tree = buildOutlineTree(loopGraph, { work: "waiting" }, { work: true });
    expect(tree.map((n) => n.key)).toEqual(["work", "check"]);
    expect(tree[0]!.statusLabel).toBe("needs you");
    expect(tree[0]!.deps).toEqual([]); // the back edge from Check is a loop, not an "after:"
  });
});

describe("outlineKey", () => {
  const tree = buildOutlineTree(graph);
  const expanded = new Set(["sub"]);

  it("ArrowDown/Up, Home and End move over visible rows", () => {
    expect(outlineKey(tree, expanded, "plan", "ArrowDown")).toEqual({ focusKey: "build" });
    expect(outlineKey(tree, expanded, "build", "ArrowUp")).toEqual({ focusKey: "plan" });
    expect(outlineKey(tree, expanded, "build", "Home")).toEqual({ focusKey: "plan" });
    expect(outlineKey(tree, expanded, "build", "End")).toEqual({ focusKey: "review" });
    expect(outlineKey(tree, expanded, "review", "ArrowDown")).toEqual({}); // clamped, no wrap
  });

  it("ArrowRight expands then enters; ArrowLeft collapses then leaves to the parent", () => {
    const collapsed = new Set<string>();
    expect(outlineKey(tree, collapsed, "sub", "ArrowRight")).toEqual({ expandKey: "sub" });
    expect(outlineKey(tree, expanded, "sub", "ArrowRight")).toEqual({ focusKey: "sub--leaf-a" });
    expect(outlineKey(tree, expanded, "sub", "ArrowLeft")).toEqual({ collapseKey: "sub" });
    expect(outlineKey(tree, expanded, "sub--leaf-a", "ArrowLeft")).toEqual({ focusKey: "sub" });
    expect(outlineKey(tree, new Set(["plan"]), "plan", "Enter")).toEqual({});
  });

  it("flattenOutline hides children of collapsed parents", () => {
    expect(flattenOutline(tree, new Set()).map((n) => n.key)).toEqual(["plan", "build", "sub", "review"]);
    expect(flattenOutline(tree, expanded).map((n) => n.key))
      .toEqual(["plan", "build", "sub", "sub--leaf-a", "sub--leaf-b", "review"]);
  });
});

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
});

const render = async (props: Partial<Parameters<typeof GraphOutline>[0]> = {}) => {
  const onSelect = vi.fn();
  root = createRoot(container!);
  await act(async () => {
    root!.render(createElement(GraphOutline, {
      graph, statuses: { plan: "done" }, selectedId: "build", onSelect, ...props,
    }));
  });
  return onSelect;
};
const row = (key: string) => container!.querySelector<HTMLElement>(`[data-outline-key="${key}"]`)!;
const keyDown = async (key: string) => {
  await act(async () => {
    row(document.activeElement?.closest?.("[data-outline-key]")?.getAttribute("data-outline-key") ?? "build")
      .dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
  });
};

describe("GraphOutline component", () => {
  it("renders a tree with levels, expanded state, labels and the selected row", async () => {
    await render();
    const items = [...container!.querySelectorAll<HTMLElement>('[role="treeitem"]')];
    expect(items.map((i) => i.dataset.outlineKey)).toEqual(
      ["plan", "build", "sub", "sub--leaf-a", "sub--leaf-b", "review"]);
    expect(row("sub").getAttribute("aria-expanded")).toBe("true");
    expect(row("sub--leaf-a").getAttribute("aria-level")).toBe("2");
    expect(row("sub--leaf-a").getAttribute("aria-expanded")).toBeNull();
    expect(row("build").getAttribute("aria-selected")).toBe("true");
    expect(row("plan").getAttribute("aria-selected")).toBe("false");
    expect(row("build").getAttribute("aria-label")).toContain("after Plan");
    expect(container!.querySelector('[role="tree"]')).not.toBeNull();
  });

  it("reflects an external selection change on the rows (canvas -> outline)", async () => {
    const onSelect = vi.fn();
    root = createRoot(container!);
    const el = (sel: string) => createElement(GraphOutline, { graph, statuses: {}, selectedId: sel, onSelect });
    await act(async () => { root!.render(el("plan")); });
    expect(row("plan").getAttribute("aria-selected")).toBe("true");
    await act(async () => { root!.render(el("review")); });
    expect(row("review").getAttribute("aria-selected")).toBe("true");
    expect(row("plan").getAttribute("aria-selected")).toBe("false");
  });

  it("ArrowDown moves DOM focus and the roving tabindex; Enter selects the node", async () => {
    const onSelect = await render();
    row("build").focus();
    expect(document.activeElement).toBe(row("build"));
    await keyDown("ArrowDown");
    expect(document.activeElement).toBe(row("sub"));
    expect(row("sub").tabIndex).toBe(0);
    expect(row("build").tabIndex).toBe(-1);
    await keyDown("Enter");
    expect(onSelect).toHaveBeenCalledWith("sub");
  });

  it("ArrowLeft on an expanded subgraph collapses it; ArrowRight expands it again", async () => {
    await render();
    row("sub").focus();
    await keyDown("ArrowLeft");
    expect(row("sub").getAttribute("aria-expanded")).toBe("false");
    expect(row("sub--leaf-a")).toBeNull();
    await keyDown("ArrowRight");
    expect(row("sub").getAttribute("aria-expanded")).toBe("true");
    expect(row("sub--leaf-a")).not.toBeNull();
  });

  it("clicking a subgraph child selects the subgraph node (opens its panel)", async () => {
    const onSelect = await render();
    await act(async () => { row("sub--leaf-b").click(); });
    expect(onSelect).toHaveBeenCalledWith("sub");
  });

  it("ArrowRight into a child leaves DOM focus and the roving tabindex on the child, not the parent", async () => {
    await render();
    row("sub").focus();
    await keyDown("ArrowRight");
    expect(document.activeElement).toBe(row("sub--leaf-a"));
    expect(row("sub--leaf-a").tabIndex).toBe(0);
    expect(row("sub").tabIndex).toBe(-1);
  });

  it("clicking a nested child calls onSelect exactly once", async () => {
    const onSelect = await render();
    await act(async () => { row("sub--leaf-b").click(); });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith("sub");
  });

  it("a status poll (same selection, fresh data) does not move the roving row away from the focused item", async () => {
    const onSelect = vi.fn();
    root = createRoot(container!);
    const el = (statuses: Record<string, string>, sel: string) =>
      createElement(GraphOutline, { graph, statuses: statuses as never, selectedId: sel, onSelect });
    await act(async () => { root!.render(el({ plan: "done" }, "build")); });
    await act(async () => { row("review").focus(); });
    expect(row("review").tabIndex).toBe(0);
    // 5s poll shape: new statuses object, same selectedId.
    await act(async () => { root!.render(el({ plan: "running", build: "done" }, "build")); });
    expect(document.activeElement).toBe(row("review"));
    expect(row("review").tabIndex).toBe(0);
    expect(row("build").tabIndex).toBe(-1);
    // But a genuine selection change still syncs the roving row.
    await act(async () => { root!.render(el({ plan: "running", build: "done" }, "plan")); });
    expect(row("plan").tabIndex).toBe(0);
    expect(row("review").tabIndex).toBe(-1);
  });

  it("deselect then reselect the same node re-syncs the roving row to it", async () => {
    const onSelect = vi.fn();
    root = createRoot(container!);
    const el = (statuses: Record<string, string>, sel: string | null) =>
      createElement(GraphOutline, { graph, statuses: statuses as never, selectedId: sel, onSelect });
    await act(async () => { root!.render(el({ plan: "done" }, "build")); });
    await act(async () => { row("review").focus(); });
    // Poll refresh with the same selection must not steal the roving row.
    await act(async () => { root!.render(el({ plan: "running", build: "done" }, "build")); });
    expect(row("review").tabIndex).toBe(0);
    expect(row("build").tabIndex).toBe(-1);
    // Deselect, then reselect the same node: the roving row moves back to it.
    await act(async () => { root!.render(el({ plan: "running", build: "done" }, null)); });
    await act(async () => { root!.render(el({ plan: "running", build: "done" }, "build")); });
    expect(row("build").tabIndex).toBe(0);
    expect(row("review").tabIndex).toBe(-1);
  });

  it("status changes update the row text and announce through the live region", async () => {
    const onSelect = vi.fn();
    root = createRoot(container!);
    const el = (s: string) => createElement(GraphOutline, { graph, statuses: { build: s } as never, selectedId: null, onSelect });
    await act(async () => { root!.render(el("waiting")); });
    expect(row("build").textContent).toContain("waiting for inputs");
    await act(async () => { root!.render(el("running")); });
    expect(row("build").textContent).toContain("running");
    const live = container!.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toContain("Build: running");
  });
});
