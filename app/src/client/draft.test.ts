import { describe, expect, it } from "vitest";
import { openGraphState, resetView, startDraftState, type CurrentGraph } from "./draft.ts";

const open: CurrentGraph = { projectId: "p1", name: "graph-a" };

describe("draft navigation", () => {
  it("starting a draft in the project with an open graph drops the graph view", () => {
    const next = startDraftState(open, null, "p1");
    expect(next.current).toEqual({ projectId: "p1", name: null });
    expect(next.draft).toEqual({ projectId: "p1", n: 1 });
    expect(next.reset).toEqual(resetView());
    expect(next.reset.data).toBeNull();
    expect(next.reset.live).toBeNull();
    expect(next.reset.selection).toEqual({ type: "architect" });
    expect(next.reset.canvasMode).toBe("current");
    expect(next.reset.seenProposalKey).toBeNull();
  });

  it("starting a second draft keeps a fresh key and still resets", () => {
    const first = startDraftState(open, null, "p1");
    const second = startDraftState(first.current, first.draft, "p1");
    expect(second.draft.n).toBe(first.draft.n + 1);
    expect(second.reset).toEqual(resetView());
  });

  it("starting a draft in another project switches project and resets", () => {
    const next = startDraftState(open, null, "p2");
    expect(next.current).toEqual({ projectId: "p2", name: null });
    expect(next.reset).toEqual(resetView());
  });

  it("starting a draft with no graph open still resets stale state", () => {
    const next = startDraftState({ projectId: "p1", name: null }, null, "p1");
    expect(next.reset).toEqual(resetView());
  });

  it("opening a graph clears draft state, unless that graph is already current", () => {
    expect(openGraphState(open, "p1", "graph-a").reset).toBeNull();
    expect(openGraphState({ projectId: "p1", name: null }, "p1", "graph-a").reset).toEqual(resetView());
    expect(openGraphState(open, "p2", "graph-b").current).toEqual({ projectId: "p2", name: "graph-b" });
    expect(openGraphState(open, "p2", "graph-b").reset).toEqual(resetView());
  });
});
