// @vitest-environment jsdom
// The collector checkbox must name every settling outcome, needs-user included.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GraphNodeEditor } from "./GraphNodeEditor.tsx";
import type { ProjectApi } from "./api.ts";
import type { Graph, GraphNode } from "../shared/types.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const node: GraphNode = {
  id: "a", title: "a", prompt: "", input: { files: [] }, output: { files: [], summary: true }, when: "settled",
};
const graph: Graph = { name: "g", goal: "g", version: 1, nodes: [node], edges: [] };
const client = { skills: async () => [] } as unknown as ProjectApi;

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
});

describe("GraphNodeEditor collector label", () => {
  it("names needs-user as a settling outcome", async () => {
    await act(async () => {
      root = createRoot(container!);
      root.render(createElement(GraphNodeEditor, {
        client, graph, node, models: [], onSaved: () => {}, onCancel: () => {},
      }));
    });
    expect(container!.textContent).toContain("done, skipped, failed or needs-user");
  });
});
