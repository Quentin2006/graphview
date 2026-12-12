import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Canvas } from "./client/Canvas.tsx";
import { Sidebar, type SidebarProps } from "./client/Sidebar.tsx";
import type { Graph } from "./shared/types.ts";
import type { GraphSummary, ProjectSummary } from "./client/api.ts";

// Render through component props and React Flow's public React interface; no DOM, browser,
// network, timers, or project fixtures are needed for these deterministic contract checks.
const graph: Graph = {
  name: "fixture", goal: "fixture graph", version: 1,
  nodes: [
    { id: "start", title: "Start work", prompt: "", input: { files: [] }, output: { files: [], summary: true } },
    { id: "finish", title: "Finish work", prompt: "", input: { files: [] }, output: { files: [], summary: true } },
  ], edges: [{ from: "start", to: "finish", label: "deliver" }],
};
const project: ProjectSummary = { id: "p1", name: "Fixture project", path: "/fixture", isDefault: true, missing: false };
const summary = (name: string, status: string): GraphSummary => ({ name, status, goal: "", version: 1, counts: {}, needYou: 0 });

const sidebarProps = (overrides: Partial<SidebarProps> = {}): SidebarProps => ({
  projects: [project], graphsByProject: { p1: [summary("active", "running"), summary("done", "finished")] },
  query: "", onQueryChange: vi.fn(), current: { projectId: "p1", name: "active" },
  onOpen: vi.fn(), onProjectAdded: vi.fn(), onProjectRemoved: vi.fn(),
  onGraphDeleted: vi.fn(), onNewGraph: vi.fn(), onGraphStatusChanged: vi.fn(),
  activity: null, collapsed: false, onToggleCollapsed: vi.fn(), railAlert: null,
  onOpenSettings: vi.fn(), notify: { state: "off", hint: "", onToggle: vi.fn() },
  notifications: { entries: [], unread: 0, onRead: vi.fn(), onClear: vi.fn(), onOpen: vi.fn() }, ...overrides,
});

// React Flow needs layout/browser APIs to mount. SSR exercises the Canvas's documented graph,
// status, selection and mode props without substituting internal implementation modules.
function canvasMarkup(props: Parameters<typeof Canvas>[0]): string {
  return renderToStaticMarkup(createElement(Canvas, props));
}

describe("Canvas component contract", () => {
  it("renders graph identity and legacy notice from ordinary props", () => {
    const html = canvasMarkup({ graph, statuses: { start: "done" }, selection: { type: "node", id: "start" }, onSelect: vi.fn(), legacy: "Old format" });
    expect(html).toContain('id="canvas"');
    expect(html).toContain("Legacy graph: display only");
    expect(html).toContain('aria-roledescription="node"');
    expect(html).toContain("Start work");
  });

  it("handles no live run and unknown status entries without throwing", () => {
    expect(() => canvasMarkup({ graph, statuses: { absent: "failed" }, selection: { type: "architect" }, onSelect: vi.fn() })).not.toThrow();
  });

  it("renders proposed-mode controls and legend when comparison is supplied", () => {
    const current = graph;
    const proposalGraph = { ...graph, nodes: graph.nodes.map((n) => n.id === "finish" ? { ...n, title: "Finish revised work" } : n) };
    const diff = { nodes: [{ id: "finish", status: "changed" as const, changes: [{ field: "title", before: "Finish work", after: "Finish revised work" }] }], edges: [], graph: [], counts: { added: 0, removed: 0, changed: 1, unchanged: 1 }, isNew: false };
    const html = canvasMarkup({ graph, statuses: {}, selection: { type: "node", id: "finish" }, onSelect: vi.fn(), mode: "proposed", onModeChange: vi.fn(), diff: { current, proposalGraph, diff } });
    expect(html).toContain("Proposed changes");
    expect(html).toContain("changed");
  });
});

describe("Sidebar component contract", () => {
  it("shows the flat list's loading/empty states and the settled shelf", () => {
    const loading = renderToStaticMarkup(createElement(Sidebar, { ...sidebarProps(), graphsByProject: { p1: undefined } }));
    expect(loading).toContain("Loading…");
    const empty = renderToStaticMarkup(createElement(Sidebar, { ...sidebarProps(), graphsByProject: { p1: [] } }));
    expect(empty).toContain("No graphs yet");
    const html = renderToStaticMarkup(createElement(Sidebar, sidebarProps()));
    expect(html).toContain("active");
    // No folder rows: the project only appears in each row's tooltip (name, path, goal, status).
    expect(html).toContain("/fixture");
    expect(html).toContain("Settled");
  });

  it("shows searchable empty/loading/error-safe output and collapsed rail actions", () => {
    const empty = renderToStaticMarkup(createElement(Sidebar, sidebarProps({ query: "absent", graphsByProject: { p1: [] } })));
    expect(empty).toContain("No matching graphs");
    const loading = renderToStaticMarkup(createElement(Sidebar, sidebarProps({ query: "active", graphsByProject: { p1: undefined } })));
    expect(loading).toContain("Loading graphs…");
    const collapsed = renderToStaticMarkup(createElement(Sidebar, sidebarProps({ collapsed: true, railAlert: "failed" })));
    expect(collapsed).toContain("Expand sidebar");
    expect(collapsed).toContain("New graph");
    expect(collapsed).toContain("Something failed in one of your graphs");
  });
});
