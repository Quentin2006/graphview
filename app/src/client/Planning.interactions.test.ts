// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Graph } from "../shared/types.ts";
import type { Proposal } from "./api.ts";
import { PlanningInterviewForm, ProposalHistory } from "./Planning.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLElement | null = null;

const node = (id: string, title = id) => ({ id, title, prompt: `p ${id}`, input: { files: [] }, output: { files: [], summary: true as const } });
const graph = (nodes: Graph["nodes"], version = 1): Graph => ({ name: "g", goal: "goal", version, nodes, edges: [] });
const proposal = (g: Graph, createdAt: string): Proposal => ({ graph: g, diff: [], createdAt });

const render = async (el: ReactElement) => {
  root = createRoot(container!);
  await act(async () => { root!.render(el); });
};

beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); });
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null; container?.remove(); container = null;
});

describe("ProposalHistory interactions", () => {
  it("compares the two ticked proposals oldest → newest, whichever was ticked first", async () => {
    const earlier = proposal(graph([node("a")], 1), "2026-01-01T00:00:00.000Z");
    const later = proposal(graph([node("b")], 2), "2026-01-02T00:00:00.000Z");
    await render(createElement(ProposalHistory, { history: [later, earlier], loading: false, error: "" }));
    const boxes = [...container!.querySelectorAll<HTMLInputElement>("input[type=checkbox]")];
    await act(async () => { boxes[0]!.click(); }); // newest first
    await act(async () => { boxes[1]!.click(); });
    const meta = container!.querySelector(".cmeta")!.textContent!;
    expect(meta.indexOf("v1")).toBeLessThan(meta.indexOf("v2"));
  });

  it("skips a shape-corrupt history entry instead of crashing", async () => {
    const good = proposal(graph([node("a")], 1), "2026-01-01T00:00:00.000Z");
    const corrupt = { graph: {} as Graph, diff: [], createdAt: "2026-01-02T00:00:00.000Z" };
    await render(createElement(ProposalHistory, { history: [corrupt, good], loading: false, error: "" }));
    expect(container!.textContent).toContain("v1");
    expect(container!.querySelectorAll("input[type=checkbox]")).toHaveLength(1);
  });
});

describe("PlanningInterviewForm interactions", () => {
  it("does not send an answerless message when nothing is required", async () => {
    const onSubmit = vi.fn(async () => true);
    await render(createElement(PlanningInterviewForm, {
      interview: { questions: [{ id: "notes", label: "Notes?", choices: [], required: false }] },
      onSubmit,
    }));
    const button = [...container!.querySelectorAll("button")].find((b) => b.textContent === "Send answers")!;
    expect((button as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { button.click(); });
    expect(onSubmit).not.toHaveBeenCalled();

    const input = container!.querySelector<HTMLInputElement>("input.planning-text")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "keep it small");
    await act(async () => { input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => { button.click(); });
    expect(onSubmit).toHaveBeenCalledWith("Answers to your planning questions:\n- Notes?: keep it small");
  });
});
