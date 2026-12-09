import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { projectApi } from "./api.ts";
import { ArchitectPanel, NodePanel } from "./Panels.tsx";

const node: GraphNode = {
  id: "gate", title: "Check results", kind: "condition", prompt: "Check the work",
  input: { files: [] }, output: { files: [], summary: true },
  condition: { routes: [{ name: "retry", description: "Needs another pass" }, { name: "done", description: "Passed" }] },
};
const graph: Graph = { name: "graph", goal: "goal", version: 1, nodes: [node], edges: [] };
const noop = () => {};
const client = projectApi("test");

describe("node and Architect controls", () => {
  it("shows a running condition agent's conversation and Start fresh control", () => {
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "running", live: { status: "running", conversationId: 42 },
      inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html).toContain("Condition agent");
    expect(html).toContain("Needs another pass");
    expect(html).toContain("No conversation items yet.");
    expect(html).toContain(">Start fresh</button>");
  });

  it("keeps the condition outcome but removes steering and restart controls in a legacy graph", () => {
    const html = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "running", live: { status: "running", conversationId: 42, route: "retry", routeReason: "Please fix the failing checks." },
      readOnly: true, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(html).toContain("Please fix the failing checks.");
    expect(html).not.toContain("Start fresh");
    expect(html).not.toContain("<textarea");
  });

  it("shows the Edit affordance for a waiting node, not when read-only or running", () => {
    const waiting = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(waiting).toContain(">Edit</button>");
    const readOnlyHtml = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "waiting", live: null, readOnly: true, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(readOnlyHtml).not.toContain(">Edit</button>");
    const running = renderToStaticMarkup(createElement(NodePanel, {
      client, graph, node, status: "running", live: { status: "running", conversationId: 42 }, inbox: [], onAction: noop, onBack: noop,
    }));
    expect(running).not.toContain(">Edit</button>");
  });

  it("disables applying a proposal to a legacy graph", () => {
    const html = renderToStaticMarkup(createElement(ArchitectPanel, {
      client, graph, hasArchitect: true, readOnly: true, proposal: { graph, diff: [], createdAt: "2026-01-01" },
      onApprove: async () => {}, onDiscard: async () => {}, onRefresh: noop,
    }));
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Apply<\/button>/);
    expect(html).not.toContain("<textarea");
  });
});
