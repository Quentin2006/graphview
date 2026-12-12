import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "./types.ts";
import type { NodeUsage } from "./runstate.ts";
import { activeMs, diffRuns, maxAttempt, upsertRunRecord, visibleCost, type RunRecord } from "./observability.ts";

const node = (id: string): GraphNode => ({ id, title: id, prompt: id, input: { files: [] }, output: { files: [], summary: true } });
const graph = (ids: string[]): Graph => ({ name: "g", goal: "g", version: 1, nodes: ids.map(node), edges: [] });
const usage = (tokens: number, cost: number, model = "anthropic/claude", known = true): NodeUsage => ({
  input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, costTotal: cost, known,
  byModel: { [model]: { input: tokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: tokens, costTotal: cost } },
});
const record = (over: Partial<RunRecord> = {}): RunRecord => ({
  schema: 1, runId: "r1", graph: graph(["a"]), graphHash: "h", startedAt: "2026-01-01T00:00:00Z", finishedAt: "2026-01-01T00:00:10Z",
  status: "done", nodes: {}, actions: [], ...over,
});

describe("upsertRunRecord", () => {
  it("replaces the same run id in place and keeps newest first", () => {
    const a = record({ runId: "a", status: "done" });
    const b = record({ runId: "b" });
    const runs = upsertRunRecord([a, b], record({ runId: "b", status: "finished" }));
    expect(runs.map((r) => [r.runId, r.status])).toEqual([["b", "finished"], ["a", "done"]]);
  });

  it("caps the archive at the limit, dropping the oldest", () => {
    const runs = Array.from({ length: 20 }, (_, i) => record({ runId: `r${i}` }));
    const next = upsertRunRecord(runs, record({ runId: "new" }));
    expect(next).toHaveLength(20);
    expect(next[0]!.runId).toBe("new");
    expect(next.at(-1)!.runId).toBe("r18");
  });

  it("accepts a missing history", () => {
    expect(upsertRunRecord(undefined, record())).toHaveLength(1);
  });
});

describe("usage and timing helpers", () => {
  it("clamps malformed and open segments to zero instead of a negative duration", () => {
    expect(activeMs([
      { attempt: 1, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:05Z" },
      { attempt: 1, startedAt: "2026-01-01T00:00:10Z" },
      { attempt: 2, startedAt: "not a date", endedAt: "2026-01-01T00:00:20Z" },
      { attempt: 2, startedAt: "2026-01-01T00:00:30Z", endedAt: "2026-01-01T00:00:20Z" },
    ])).toBe(5_000);
  });

  it("takes the highest attempt from segments", () => {
    expect(maxAttempt([{ attempt: 1, startedAt: "x" }, { attempt: 3, startedAt: "x" }])).toBe(3);
    expect(maxAttempt(undefined)).toBe(0);
  });

  it("never counts a subscription provider's catalog cost", () => {
    expect(visibleCost(usage(10, 0.5))).toBe(0.5);
    expect(visibleCost(usage(10, 0.5, "openai-codex/gpt"))).toBe(0);
    expect(visibleCost(usage(10, 0.5, "github-copilot/gpt"))).toBe(0);
    expect(visibleCost(usage(10, 0.5, "anthropic/claude", false))).toBe(0);
    // No per-model breakdown: nothing can be filtered, so no cost is shown (the UI shows none either).
    expect(visibleCost({ ...usage(10, 0.5), byModel: {} })).toBe(0);
  });
});

describe("diffRuns", () => {
  it("reports per-node status, attempts, tokens, cost, route, files and failure changes", () => {
    const before = record({ nodes: { a: {
      title: "A", kind: "agent", status: "running", route: null, outputFiles: ["old.txt"], segments: [{ attempt: 1, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z" }],
      usage: usage(10, 0.1),
    } } });
    const after = record({ status: "attention", nodes: { a: {
      title: "A", kind: "agent", status: "failed", route: "retry", outputFiles: ["new.txt"], failure: "boom",
      segments: [
        { attempt: 1, startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z" },
        { attempt: 2, startedAt: "2026-01-01T00:00:03Z", endedAt: "2026-01-01T00:00:06Z" },
      ],
      usage: usage(25, 0.4),
    } } });
    const diff = diffRuns(before, after);
    expect(diff.status).toEqual({ before: "done", after: "attention" });
    expect(diff.nodes[0]).toMatchObject({
      id: "a", statusBefore: "running", statusAfter: "failed", statusChanged: true, attemptDelta: 1,
      activeMsDelta: 3_000, tokensDelta: 15, routeBefore: null, routeAfter: "retry",
      routeChanged: true, outputFilesAdded: ["new.txt"], outputFilesRemoved: ["old.txt"], failureAppeared: "boom",
    });
    expect(diff.nodes[0]!.costDelta).toBeCloseTo(0.3);
    expect(diff.totals.delta.tokens).toBe(15);
    expect(diff.totals.delta.activeMs).toBe(3_000);
  });

  it("reports a cleared failure and an added/removed node", () => {
    const before = record({ nodes: {
      a: { title: "A", kind: "agent", status: "failed", outputFiles: [], failure: "boom", segments: [] },
      gone: { title: "Gone", kind: "agent", status: "done", outputFiles: [], segments: [] },
    } });
    const after = record({ nodes: { a: { title: "A", kind: "agent", status: "done", outputFiles: [], segments: [] } } });
    const [a, gone] = diffRuns(before, after).nodes;
    expect(a).toMatchObject({ failureCleared: true, statusChanged: true });
    expect(gone).toMatchObject({ removed: true, added: false });
  });

  it("carries graph-shape changes in the header", () => {
    const before = record({ graph: graph(["a", "b"]) });
    const after = record({ graph: graph(["a", "c"]) });
    expect(diffRuns(before, after).graph.counts).toEqual({ added: 1, removed: 1, changed: 0, unchanged: 1 });
  });
});
