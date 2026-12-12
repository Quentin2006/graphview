import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { Graph } from "../shared/types.ts";
import type { Proposal } from "./api.ts";
import { PlanningInterviewForm, ProposalCompare, ProposalHistory } from "./Planning.tsx";

const node = (id: string, title = id) => ({ id, title, prompt: `p ${id}`, input: { files: [] }, output: { files: [], summary: true as const } });
const graph = (nodes: Graph["nodes"], version = 1): Graph => ({ name: "g", goal: "goal", version, nodes, edges: [] });
const proposal = (g: Graph, createdAt: string): Proposal => ({ graph: g, diff: [], createdAt });

describe("PlanningInterviewForm", () => {
  it("renders one field per question with choices, free text and required marks", () => {
    const html = renderToStaticMarkup(createElement(PlanningInterviewForm, {
      interview: {
        questions: [
          { id: "stack", label: "Which stack?", choices: ["React", "Vue"], required: true },
          { id: "notes", label: "Anything else?", choices: [], required: false },
        ],
      },
      onSubmit: async () => true,
    }));
    expect(html).toContain("Which stack? *");
    expect(html).toContain('value="React"');
    expect(html).toContain('value="Vue"');
    expect(html).toContain("Or type your own answer…");
    expect(html).toContain("Anything else?");
    expect(html).toContain("Type your answer…");
    expect(html).toContain("Send answers");
  });
});

describe("proposal history + compare", () => {
  const earlier = proposal(graph([node("a"), node("b")], 1), "2026-01-01T00:00:00.000Z");
  const later = proposal(graph([node("a", "Renamed"), node("c")], 2), "2026-01-02T00:00:00.000Z");

  it("lists entries with compare checkboxes and an empty state", () => {
    const html = renderToStaticMarkup(createElement(ProposalHistory, { history: [later, earlier], loading: false, error: "" }));
    expect(html).toContain("Proposal history");
    expect(html).toContain("v2");
    expect(html).toContain("v1");
    expect(html).not.toContain("Tick one more proposal to compare");
    const empty = renderToStaticMarkup(createElement(ProposalHistory, { history: [], loading: false, error: "" }));
    expect(empty).toContain("No past proposals yet");
  });

  it("compares two proposals with the diff helpers (added/removed/changed)", () => {
    const html = renderToStaticMarkup(createElement(ProposalCompare, { earlier, later }));
    expect(html).toContain("1 added");
    expect(html).toContain("1 removed");
    expect(html).toContain("1 changed");
    expect(html).toContain("Renamed");
  });

  it("reports no differences for identical proposals", () => {
    const html = renderToStaticMarkup(createElement(ProposalCompare, { earlier, later: proposal(earlier.graph, "2026-01-03T00:00:00.000Z") }));
    expect(html).toContain("No structural changes.");
    expect(html).toContain("No differences between these two proposals.");
  });
});
