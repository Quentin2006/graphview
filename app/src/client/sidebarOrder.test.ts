import { describe, expect, it } from "vitest";
import { graphTitle, humanizeGraphId } from "../shared/graphTitle.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";
import { graphRank, graphStatusKind, isFinishedGraph, searchGraphs, sortGraphs, splitFlatGraphs, splitGraphs } from "./sidebarOrder.ts";

const g = (name: string, status = "draft", extra: Partial<GraphSummary> = {}): GraphSummary => ({
  name, status, goal: "", version: 1, counts: {}, needYou: 0, ...extra,
});
const project = (id: string, missing = false): ProjectSummary => ({ id, name: `Project ${id}`, path: `/${id}`, isDefault: false, missing });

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

  it("breaks ties by the displayed title, not the id", () => {
    const zebra = g("a-first-id", "draft", { title: "Zebra work" });
    const apple = g("z-last-id", "draft", { title: "Apple work" });
    const legacy = g("middle_graph");
    expect(sortGraphs([zebra, legacy, apple]).map((x) => graphTitle(x.name, x.title)))
      .toEqual(["Apple work", "Middle graph", "Zebra work"]);
    const doneZ = g("a-done", "finished", { title: "Zulu" });
    const doneA = g("z-done", "finished", { title: "Alpha" });
    expect(splitGraphs([doneZ, doneA]).finished.map((x) => x.name)).toEqual(["z-done", "a-done"]);
  });

  it("does not mutate its input", () => {
    const list = [g("b", "finished"), g("a")];
    const copy = [...list];
    sortGraphs(list);
    expect(list).toEqual(copy);
  });
});

describe("finished graph grouping", () => {
  it("moves graphs out of the main list on Finish and back on Reopen", () => {
    const graph = g("work", "done");
    const other = g("aaa", "finished");
    const finished = { ...graph, status: "finished" };
    expect(splitGraphs([graph, other])).toEqual({ unfinished: [graph], finished: [other] });
    expect(splitGraphs([finished, other])).toEqual({ unfinished: [], finished: [other, finished] });
    expect(splitGraphs([{ ...finished, status: "done" }, other])).toEqual({ unfinished: [graph], finished: [other] });
  });
});

describe("flat cross-project sidebar list", () => {
  const a = project("a");
  const b = project("b");
  const gone = project("gone", true);
  const lists = {
    a: [g("run", "running"), g("fin-a", "finished")],
    b: [g("bad", "paused", { counts: { failed: 1 } }), g("you", "attention", { needYou: 1 }), g("fin-b", "finished")],
    gone: [g("hidden", "running")],
  };

  it("merges all projects into one list: unfinished (urgency-sorted) first, settled last", () => {
    const { unfinished, finished } = splitFlatGraphs([a, b, gone], lists);
    expect(unfinished.map((e) => e.graph.name)).toEqual(["bad", "you", "run"]);
    expect(finished.map((e) => e.graph.name)).toEqual(["fin-a", "fin-b"]);
  });

  it("skips missing projects and unloaded lists", () => {
    const { unfinished, finished } = splitFlatGraphs([a, gone], { a: lists.a });
    expect(unfinished.map((e) => e.graph.name)).toEqual(["run"]);
    expect(finished.map((e) => e.graph.name)).toEqual(["fin-a"]);
  });

  it("keeps the project with each graph and sorts ties by displayed title", () => {
    const { unfinished } = splitFlatGraphs([a, b], { a: [g("zeta")], b: [g("alpha")] });
    expect(unfinished.map((e) => [e.project.id, e.graph.name])).toEqual([["b", "alpha"], ["a", "zeta"]]);
  });
});

describe("graph status kind (right-side row icon)", () => {
  it("reports failed for failed or invalid graphs", () => {
    expect(graphStatusKind(g("a", "paused", { counts: { failed: 1 } }))).toBe("failed");
    expect(graphStatusKind(g("a", "done", { invalid: true }))).toBe("failed");
  });

  it("reports attention for needYou or an attention status", () => {
    expect(graphStatusKind(g("a", "paused", { needYou: 2 }))).toBe("attention");
    expect(graphStatusKind(g("a", "attention"))).toBe("attention");
  });

  it("reports running, done (incl. finished), draft and waiting", () => {
    expect(graphStatusKind(g("a", "running"))).toBe("running");
    expect(graphStatusKind(g("a", "done"))).toBe("done");
    expect(graphStatusKind(g("a", "finished"))).toBe("done");
    expect(graphStatusKind(g("a", "draft", { draft: true }))).toBe("draft");
    expect(graphStatusKind(g("a", "paused"))).toBe("waiting");
  });
});

describe("graph titles", () => {
  it("humanises legacy ids and prefers stored titles", () => {
    expect(humanizeGraphId("waht-nodes_do_have")).toBe("Waht nodes do have");
    expect(humanizeGraphId("use__HTTP-client")).toBe("Use HTTP client");
    expect(graphTitle("new_graph-2", " ")).toBe("New graph 2");
    expect(graphTitle("new_graph-2", "Simplify graph nodes")).toBe("Simplify graph nodes");
  });
});

describe("sidebar search", () => {
  const a = project("a");
  const b = project("b");
  const projects = [a, b, project("not-loaded"), project("missing", true)];
  const current = g("setup", "running", { title: "Configure API" });
  const finished = g("setup", "finished", { title: "Retire API" });
  const legacy = g("legacy_api-setup");
  const lists = { a: [current], b: [finished, legacy], missing: [current], removed: [current] };

  it("finds case-insensitive title substrings across projects, including finished graphs", () => {
    expect(searchGraphs(projects, lists, "  re aPi ")).toEqual([{ project: a, graph: current }, { project: b, graph: finished }]);
  });

  it("matches raw ids and humanised legacy titles", () => {
    expect(searchGraphs(projects, lists, "API-SET")).toEqual([{ project: b, graph: legacy }]);
    expect(searchGraphs(projects, lists, "legacy api")).toEqual([{ project: b, graph: legacy }]);
  });

  it("returns no results for a blank query or no matches", () => {
    expect(searchGraphs(projects, lists, " ")).toEqual([]);
    expect(searchGraphs(projects, lists, "nothing here")).toEqual([]);
  });
});
