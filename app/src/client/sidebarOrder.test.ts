import { describe, expect, it } from "vitest";
import type { GraphSummary } from "./api.ts";
import { graphRank, isFinishedGraph, sortGraphs } from "./sidebarOrder.ts";

const g = (name: string, status = "draft", extra: Partial<GraphSummary> = {}): GraphSummary => ({
  name, status, goal: "", version: 1, counts: {}, needYou: 0, ...extra,
});

describe("sidebar graph order", () => {
  it("classifies finished graphs", () => {
    expect(isFinishedGraph(g("a", "finished"))).toBe(true);
    expect(isFinishedGraph(g("a", "done"))).toBe(false);
    expect(graphRank(g("a", "finished"))).toBe(4);
  });

  it("puts finished graphs at the very bottom regardless of urgency fields", () => {
    const finished = g("a-finished", "finished", { invalid: true, counts: { failed: 2 }, needYou: 3 });
    const failed = g("b-failed", "paused", { counts: { failed: 1 } });
    const needYou = g("c-you", "attention", { needYou: 1 });
    const running = g("d-running", "running");
    const rest = g("e-rest");
    expect(sortGraphs([finished, rest, running, needYou, failed]).map((x) => x.name))
      .toEqual(["b-failed", "c-you", "d-running", "e-rest", "a-finished"]);
  });

  it("keeps existing urgency and name ordering within groups", () => {
    const list = [g("z"), g("a"), g("running", "running"), g("needs", "paused", { needYou: 2 }), g("bad", "paused", { invalid: true })];
    expect(sortGraphs(list).map((x) => x.name)).toEqual(["bad", "needs", "running", "a", "z"]);
  });

  it("sorts finished graphs by name and is stable on ties", () => {
    const a = g("z", "finished");
    const b = g("a", "finished");
    const c = g("a", "finished", { goal: "duplicate" });
    expect(sortGraphs([a, b, c]).map((x) => x.goal)).toEqual(["", "duplicate", ""]);
  });

  it("does not mutate its input", () => {
    const list = [g("b", "finished"), g("a")];
    const copy = [...list];
    sortGraphs(list);
    expect(list).toEqual(copy);
  });
});
