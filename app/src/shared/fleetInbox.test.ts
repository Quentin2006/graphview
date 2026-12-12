import { describe, expect, it } from "vitest";
import { collectFleetItems, clampTourIndex, tourKeyAction, tourStep, type FleetGraphInput } from "./fleetInbox.ts";
import type { LiveRunState } from "./runstate.ts";

const live = (over: Partial<LiveRunState> = {}): LiveRunState => ({
  status: "running", nodes: {}, inbox: [], ...over,
});

const graph = (over: Partial<FleetGraphInput> = {}): FleetGraphInput => ({
  projectId: "p1", projectName: "Alpha", graph: "g1", live: null, ...over,
});

describe("collectFleetItems", () => {
  it("aggregates questions, held, failed, proposals across two projects", () => {
    const items = collectFleetItems([
      graph({
        live: live({
          nodes: { build: { status: "failed", conversationId: 1, failure: "check failed" }, ask: { status: "needs-user", conversationId: 1 } },
          inbox: [
            { id: "q1", kind: "question", node: "ask", conversationId: 1, taskId: 7, text: "Which db?" },
            { id: "h1", kind: "held", node: "build", conversationId: 1, taskId: 3, text: "rm -rf x" },
            { id: "r1", kind: "raise", node: "build", conversationId: 1, taskId: null, text: "architect handling", to: "architect" },
            { id: "d1", kind: "question", node: "ask", conversationId: 1, taskId: 8, text: "done", resolved: true },
          ],
        }),
        proposal: { createdAt: "2026-01-01T00:00:00Z" },
        skillProposals: [{ id: "s1", skill: { name: "lint", description: "Lint rules" } }],
        nodeTitles: { ask: "Ask user" },
      }),
      graph({
        projectId: "p2", projectName: "Beta", graph: "g2",
        live: live({ nodes: { test: { status: "failed", conversationId: 2, failure: "boom" } } }),
      }),
    ]);
    // failed first, then question/held; architect raise + resolved excluded.
    // build's held item represents the node, so no synthesized failed duplicate for it.
    expect(items.map((i) => [i.projectName, i.kind, i.node ?? i.proposalId ?? ""])).toEqual([
      ["Beta", "failed", "test"],
      ["Alpha", "question", "ask"],
      ["Alpha", "held", "build"],
      ["Alpha", "proposal", ""],
      ["Alpha", "skill-proposal", "s1"],
    ]);
    const q = items.find((i) => i.kind === "question")!;
    expect(q).toMatchObject({ taskId: 7, inboxId: "q1", nodeTitle: "Ask user", text: "Which db?" });
    expect(items.find((i) => i.kind === "skill-proposal")).toMatchObject({ proposalId: "s1", text: 'Skill "lint": Lint rules' });
    expect(items.filter((i) => i.node === "build")).toHaveLength(1);
  });

  it("synthesizes a raise for a held node with no inbox item, and skips legacy live items", () => {
    const items = collectFleetItems([
      graph({ live: live({ nodes: { wait: { status: "needs-user", conversationId: 1 } } }) }),
      graph({
        projectId: "p2", projectName: "Beta", graph: "old", legacy: true,
        live: live({ inbox: [{ id: "q", kind: "question", node: "n", conversationId: 1, taskId: 1, text: "?" }] }),
      }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "raise", node: "wait" });
  });
});

describe("attention tour navigation", () => {
  it("maps j/k/arrows/Enter and clamps at both ends", () => {
    expect(tourKeyAction("j")).toBe("next");
    expect(tourKeyAction("ArrowDown")).toBe("next");
    expect(tourKeyAction("k")).toBe("prev");
    expect(tourKeyAction("ArrowUp")).toBe("prev");
    expect(tourKeyAction("Enter")).toBe("act");
    expect(tourKeyAction("x")).toBeNull();
    expect(tourStep(0, "prev", 3)).toBe(0);
    expect(tourStep(0, "next", 3)).toBe(1);
    expect(tourStep(2, "next", 3)).toBe(2);
    expect(tourStep(1, "act", 3)).toBe(1);
    expect(clampTourIndex(9, 0)).toBe(0);
    expect(clampTourIndex(-1, 4)).toBe(0);
  });
});
