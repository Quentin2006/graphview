// @vitest-environment jsdom
// Regression Q-132: a successful non-answer action (Run from here) shared `act` used to clear
// the half-typed answer and its saved draft. Only answering clears it now.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import type { LiveInboxItem } from "../shared/runstate.ts";
import type { ProjectApi } from "./api.ts";
import { NodePanel } from "./Panels.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const node: GraphNode = {
  id: "ask", title: "Ask", prompt: "Ask the user",
  input: { files: [] }, output: { files: ["answer.md"], summary: true },
};
const graph: Graph = { name: "graph", goal: "goal", version: 1, nodes: [node], edges: [] };
const question: LiveInboxItem = {
  id: "q1", kind: "question", node: node.id, conversationId: 1, taskId: 7, text: "Which one?",
};
const noop = () => {};

const runFromHere = vi.fn(async () => ({}));
const answer = vi.fn(async () => ({}));
const client = { runFromHere, answer, previewUrl: () => "", artifactUrl: () => "" } as unknown as ProjectApi;

let root: Root | null = null;
let container: HTMLElement | null = null;

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };

const type = async (ta: HTMLTextAreaElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(ta, value);
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const click = async (el: Element) => {
  await act(async () => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await flush();
  });
};

const button = (label: string) =>
  [...container!.querySelectorAll("button")].find((b) => b.textContent === label) as HTMLButtonElement | undefined;

const textarea = () => container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Answer to node question"]')!;

beforeEach(async () => {
  vi.stubGlobal("fetch", async () => ({ ok: true, status: 200, statusText: "OK", json: async () => [] }));
  runFromHere.mockClear();
  answer.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(NodePanel, {
      client, graph, node, status: "failed", live: null, inbox: [question], onAction: noop, onBack: noop,
    }));
  });
});

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  container?.remove();
  container = null;
  vi.unstubAllGlobals();
});

describe("NodePanel answer draft", () => {
  it("keeps a typed answer when an unrelated action succeeds", async () => {
    await type(textarea(), "half-typed answer");
    await click(button("Run from here")!);
    expect(runFromHere).toHaveBeenCalled();
    expect(textarea().value).toBe("half-typed answer");
  });

  it("clears the answer once it has been sent", async () => {
    await type(textarea(), "final answer");
    await click(container!.querySelector('button[aria-label="Send"]')!);
    expect(answer).toHaveBeenCalledWith("graph", "ask", 7, "final answer");
    expect(textarea().value).toBe("");
  });
});
