import { describe, expect, it } from "vitest";
import { graphTitle, humanizeGraphId } from "../shared/graphTitle.ts";
import type { GraphSummary, ProjectSummary } from "./api.ts";
import { firstSearchResult, graphRank, graphStatusKind, isFinishedGraph, isNeverRunGraph, isSnoozedActive, partitionGraphs, pruneProjectLists, relativeTime, searchGraphs, sortGraphs, splitFlatGraphs, splitGraphs } from "./sidebarOrder.ts";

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

describe("pin / snooze partition", () => {
  const NOW = Date.parse("2026-01-01T12:00:00.000Z");
  const future = new Date(NOW + 3_600_000).toISOString();
  const past = new Date(NOW - 3_600_000).toISOString();

  it("puts pinned graphs in their own shelf and the rest in main", () => {
    const pinned = g("pinned-one", "draft", { pin: true });
    const plain = g("plain-one");
    const out = partitionGraphs([plain, pinned], NOW);
    expect(out.pinned).toEqual([pinned]);
    expect(out.main).toEqual([plain]);
    expect(out.snoozed).toEqual([]);
    expect(out.settled).toEqual([]);
  });

  it("keeps urgency order within the pinned shelf", () => {
    const pinnedFail = g("z-failed", "paused", { pin: true, counts: { failed: 1 } });
    const pinnedPlain = g("a-plain", "draft", { pin: true });
    expect(partitionGraphs([pinnedPlain, pinnedFail], NOW).pinned.map((x) => x.name)).toEqual(["z-failed", "a-plain"]);
  });

  it("snoozes a quiet graph until its wake time, and a pinned+snoozed graph sits in Snoozed", () => {
    const snoozed = g("snoozed-one", "paused", { snoozeUntil: future });
    const pinnedSnoozed = g("pinned-snoozed", "paused", { pin: true, snoozeUntil: future });
    expect(isSnoozedActive(snoozed, NOW)).toBe(true);
    const out = partitionGraphs([snoozed, pinnedSnoozed], NOW);
    expect(out.snoozed.map((x) => x.name)).toEqual(["pinned-snoozed", "snoozed-one"]);
    expect(out.pinned).toEqual([]);
    expect(out.main).toEqual([]);
  });

  it("wakes a snoozed graph early on needYou, failure, or running", () => {
    const needYou = g("needs-you", "paused", { snoozeUntil: future, needYou: 1 });
    const needYouPinned = g("needs-you-pinned", "paused", { snoozeUntil: future, needYou: 2, pin: true });
    const failed = g("failed-one", "paused", { snoozeUntil: future, counts: { failed: 1 } });
    const running = g("running-one", "running", { snoozeUntil: future });
    for (const graph of [needYou, failed, running]) expect(isSnoozedActive(graph, NOW)).toBe(false);
    const out = partitionGraphs([needYou, failed, running], NOW);
    expect(out.snoozed).toEqual([]);
    expect(out.main.map((x) => x.name)).toEqual(["failed-one", "needs-you", "running-one"]);
    // Woken but still pinned: back to the pinned shelf.
    expect(partitionGraphs([needYouPinned], NOW).pinned).toEqual([needYouPinned]);
  });

  it("an expired (or expiring) snooze is no longer snoozed", () => {
    const expired = g("expired", "paused", { snoozeUntil: past });
    const atNow = g("at-now", "paused", { snoozeUntil: new Date(NOW).toISOString() });
    const garbled = g("garbled", "paused", { snoozeUntil: "not-a-date" });
    expect(partitionGraphs([expired, atNow, garbled], NOW).snoozed).toEqual([]);
    expect(partitionGraphs([expired, atNow, garbled], NOW).main).toHaveLength(3);
  });

  it("settled wins over both pin and snooze", () => {
    const finishedPinned = g("finished-pinned", "finished", { pin: true, snoozeUntil: future });
    const out = partitionGraphs([finishedPinned], NOW);
    expect(out.settled).toEqual([finishedPinned]);
    expect(out.pinned).toEqual([]);
    expect(out.snoozed).toEqual([]);
    expect(out.main).toEqual([]);
  });

  it("splitFlatGraphs exposes the shelves across projects, keeping the legacy fields", () => {
    const a = project("a");
    const b = project("b");
    const lists = {
      a: [g("main-a"), g("pin-a", "draft", { pin: true })],
      b: [g("snooze-b", "paused", { snoozeUntil: future }), g("fin-b", "finished", { pin: true })],
    };
    const flat = splitFlatGraphs([a, b], lists, NOW);
    expect(flat.pinned.map((e) => e.graph.name)).toEqual(["pin-a"]);
    expect(flat.snoozed.map((e) => e.graph.name)).toEqual(["snooze-b"]);
    expect(flat.main.map((e) => e.graph.name)).toEqual(["main-a"]);
    expect(flat.finished.map((e) => e.graph.name)).toEqual(["fin-b"]);
    expect(flat.settled).toBe(flat.finished);
    // Legacy unfinished still holds every non-settled graph, urgency-sorted.
    expect(flat.unfinished.map((e) => e.graph.name)).toEqual(["main-a", "pin-a", "snooze-b"]);
  });
});

describe("pruning graph lists of gone projects", () => {
  it("drops a missing or removed project's list so its stale attention counts stop", () => {
    const stale = g("needs-you", "attention", { needYou: 2, counts: { failed: 1 } });
    const live = g("running", "running");
    const lists = { live: [live], gone: [stale] };
    expect(pruneProjectLists(lists, ["live"])).toEqual({ live: [live] });
  });

  it("keeps the same object when every project still exists", () => {
    const lists = { a: [g("a")], b: [g("b")] };
    expect(pruneProjectLists(lists, ["a", "b"])).toBe(lists);
  });

  it("prunes everything when no project is available", () => {
    expect(pruneProjectLists({ a: [g("a")] }, [])).toEqual({});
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

describe("relative time (graph row right slot)", () => {
  const NOW = Date.parse("2026-01-01T12:00:00.000Z");
  const ago = (ms: number) => new Date(NOW - ms).toISOString();
  const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;

  it("formats now/minutes/hours/days", () => {
    expect(relativeTime(ago(0), NOW)).toBe("now");
    expect(relativeTime(ago(30_000), NOW)).toBe("now");
    expect(relativeTime(ago(59_000), NOW)).toBe("now");
    expect(relativeTime(ago(MIN), NOW)).toBe("1m");
    expect(relativeTime(ago(5 * MIN), NOW)).toBe("5m");
    expect(relativeTime(ago(59 * MIN), NOW)).toBe("59m");
    expect(relativeTime(ago(HOUR), NOW)).toBe("1h");
    expect(relativeTime(ago(2 * HOUR), NOW)).toBe("2h");
    expect(relativeTime(ago(23 * HOUR), NOW)).toBe("23h");
    expect(relativeTime(ago(DAY), NOW)).toBe("1d");
    expect(relativeTime(ago(3 * DAY), NOW)).toBe("3d");
    expect(relativeTime(ago(45 * DAY), NOW)).toBe("45d");
  });

  it("gives \"\" for missing/invalid input and clamps future times to now", () => {
    expect(relativeTime(undefined, NOW)).toBe("");
    expect(relativeTime("", NOW)).toBe("");
    expect(relativeTime("not-a-date", NOW)).toBe("");
    expect(relativeTime(new Date(NOW + 5 * MIN).toISOString(), NOW)).toBe("now");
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

  it("matches by project name, returning that project's graphs", () => {
    const names = searchGraphs(projects, lists, "project b").map((e) => `${e.project.id}/${e.graph.name}`);
    expect(names.sort()).toEqual(["b/legacy_api-setup", "b/setup"]);
    expect(searchGraphs(projects, lists, "project a").map((e) => e.graph.name)).toEqual(["setup"]);
  });

  it("matches by goal", () => {
    const goalGraph = g("plain-id", "draft", { goal: "Rotate the staging keys weekly" });
    const lists2 = { a: [goalGraph], b: [] };
    expect(searchGraphs(projects, lists2, "staging keys")).toEqual([{ project: a, graph: goalGraph }]);
  });

  it("folds accents on both the needle and the haystacks", () => {
    const cafe = g("plain", "draft", { title: "Café menu", goal: "Zürich rollout" });
    const lists2 = { a: [cafe], b: [] };
    expect(searchGraphs(projects, lists2, "cafe")).toEqual([{ project: a, graph: cafe }]);
    expect(searchGraphs(projects, lists2, "CAFÉ")).toEqual([{ project: a, graph: cafe }]);
    expect(searchGraphs(projects, lists2, "zurich")).toEqual([{ project: a, graph: cafe }]);
    expect(searchGraphs(projects, lists2, "menu")).toEqual([{ project: a, graph: cafe }]);
  });

  it("firstSearchResult is the Enter target: first entry or null", () => {
    const hit = searchGraphs(projects, lists, "api");
    expect(firstSearchResult(hit)).toEqual(hit[0]);
    expect(firstSearchResult([])).toBeNull();
    expect(firstSearchResult(searchGraphs(projects, lists, "nothing here"))).toBeNull();
  });
});

describe("never-run graphs (no run doc to Finish)", () => {
  it("covers meta drafts (version 0) and never-started graphs (status draft), not started ones", () => {
    expect(isNeverRunGraph(g("a", "draft", { version: 0, draft: true }))).toBe(true);
    expect(isNeverRunGraph(g("a", "draft", { version: 3 }))).toBe(true);
    expect(isNeverRunGraph(g("a", "paused", { version: 0 }))).toBe(true);
    expect(isNeverRunGraph(g("a", "paused", { version: 2 }))).toBe(false);
    expect(isNeverRunGraph(g("a", "running", { version: 2 }))).toBe(false);
    expect(isNeverRunGraph(g("a", "finished", { version: 2 }))).toBe(false);
  });
});
