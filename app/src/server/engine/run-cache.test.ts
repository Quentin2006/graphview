// Q-27: the engine's in-memory caches must not grow for the process lifetime.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, deliveryFixture, edge, graphOf, until } from "../testing/delivery.ts";
import { laneAnalysisKey } from "./run.ts";

let fixture: ReturnType<typeof deliveryFixture> | undefined;
afterEach(async () => { await fixture?.dispose(); fixture = undefined; vi.unstubAllEnvs(); });

const setup = async (nodes = [agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])], hookFiredPerGraph?: number) => {
  const f = fixture = deliveryFixture(graphOf(nodes));
  await f.open(hookFiredPerGraph === undefined ? {} : { hookFiredPerGraph });
  return { f, stats: () => f.engine.run.cacheStatsForTests!() };
};

describe("engine caches", () => {
  it("replaces a graph's lane analysis when the graph is edited instead of keeping every shape", async () => {
    const { f, stats } = await setup();
    await f.start();
    await f.done();
    expect(stats().lanes).toBe(1);

    const path = join(f.repo, ".graph", "delivery", "graph.json");
    const graph = JSON.parse(readFileSync(path, "utf8"));
    graph.nodes.push(agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"]));
    graph.edges.push(edge("a", "b"));
    writeFileSync(path, JSON.stringify(graph));

    await f.engine.run.startRun("delivery");
    await until("added node done", async () => (await f.view())?.nodes.b?.status === "done");
    expect(stats().lanes).toBe(1);
  }, 60_000);

  it("lane key changes when a node becomes a milestone or a join", () => {
    const graph = graphOf([agent("a", "SUBMIT"), agent("b", "SUBMIT")], [edge("a", "b")]);
    const key = laneAnalysisKey(graph);
    expect(laneAnalysisKey({ ...graph, nodes: graph.nodes.map((n) => n.id === "b" ? { ...n, kind: "milestone" } : n) })).not.toBe(key);
    expect(laneAnalysisKey({ ...graph, nodes: graph.nodes.map((n) => n.id === "b" ? { ...n, join: { mode: "merge-all" } } : n) })).not.toBe(key);
  });

  it("caps the hook dedup entries per graph instead of dropping another graph's keys", async () => {
    const { f, stats } = await setup([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"]), agent("b", "WRITE b.txt|B; SUBMIT", ["b.txt"])], 2);
    await f.start();
    await f.done();
    expect(stats().hooks).toBe(2);
  }, 60_000);

  it("forgetGraph drops the graph's lane, hook and superseded entries", async () => {
    const { f, stats } = await setup([agent("a", "ASK stay running?")]);
    await f.start();
    await f.inbox("a", "question");
    expect(stats().lanes).toBe(1);
    expect(stats().hooks).toBeGreaterThan(0);
    expect(await f.engine.run.pauseRun("delivery")).toEqual({ ok: true });
    expect(stats().superseded).toBeGreaterThan(0);

    await f.engine.run.forgetGraph("delivery");
    expect(stats()).toEqual({ lanes: 0, hooks: 0, superseded: 0 });
  }, 60_000);

  it("resetRun drops the graph's caches", async () => {
    const { f, stats } = await setup([agent("a", "ASK stay running?")]);
    await f.start();
    await f.inbox("a", "question");
    expect(stats().lanes).toBe(1);
    expect(stats().hooks).toBeGreaterThan(0);
    expect(await f.engine.run.pauseRun("delivery")).toEqual({ ok: true });
    expect(stats().superseded).toBeGreaterThan(0);

    expect((await f.engine.run.resetRun("delivery", true)).ok).toBe(true);
    expect(stats()).toEqual({ lanes: 0, hooks: 0, superseded: 0 });
  }, 60_000);

  it("finishGraph drops the graph's caches", async () => {
    const { f, stats } = await setup();
    await f.start();
    await f.done();
    expect(stats().lanes).toBe(1);
    expect(stats().hooks).toBeGreaterThan(0);

    expect((await f.engine.run.finishGraph("delivery", true)).ok).toBe(true);
    expect(stats()).toEqual({ lanes: 0, hooks: 0, superseded: 0 });
  }, 60_000);

  it("close clears the caches", async () => {
    const { f, stats } = await setup();
    await f.start();
    await f.done();
    expect(stats().lanes).toBe(1);

    await f.engine.close();
    expect(stats()).toEqual({ lanes: 0, hooks: 0, superseded: 0 });
  }, 60_000);
});
