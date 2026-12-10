// Run timing: runId/startedAt minting, segment open/close across the lifecycle, normalization and the cap.
import { afterEach, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";
import { closeSegment, normalizeNodeRec, normalizeRunDoc, openSegment, openSegmentFor } from "./run.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

it("records one closed segment and a run id for a completed node", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]));
  await fixture.open();
  await fixture.start();
  const done = await fixture.done();
  expect(done.status).toBe("done");
  expect(typeof done.runId).toBe("string");
  expect(typeof done.startedAt).toBe("string");
  const node = done.nodes.a;
  expect(typeof node.startedAt).toBe("string");
  expect(node.segments).toHaveLength(1);
  expect(node.segments![0]).toMatchObject({ attempt: 1, endReason: "done" });
  expect(node.segments![0]!.endedAt! >= node.segments![0]!.startedAt).toBe(true);
}, 60_000);

it("pause then resume produces two segments in one attempt and keeps the run id", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "ASK wait; ASK confirm preserved; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const parked = await fixture.inbox("a", "question");
  const runId = (await fixture.view()).runId;
  expect((await fixture.view()).nodes.a.segments).toHaveLength(1);

  expect(await fixture.engine.run.pauseRun("delivery")).toEqual({ ok: true });
  const paused = await fixture.view();
  expect(paused.status).toBe("paused");
  expect(paused.nodes.a.segments).toHaveLength(1);
  expect(paused.nodes.a.segments![0]).toMatchObject({ attempt: 1, endReason: "paused" });

  await fixture.start();
  const next = await fixture.inbox("a", "question", parked.id);
  const resumed = await until("second segment", async () => {
    const v = await fixture.view();
    return v.nodes.a.segments?.length === 2 ? v : undefined;
  });
  expect(resumed.runId).toBe(runId);
  expect(resumed.nodes.a.segments!.map((s) => s.attempt)).toEqual([1, 1]);
  expect(resumed.nodes.a.segments![1]!.endedAt).toBeUndefined();

  expect(await fixture.engine.run.answerQuestion("delivery", "a", next.taskId!, "continue")).toBe(true);
  expect((await fixture.done()).nodes.a.status).toBe("done");
}, 60_000);

it("normalizes old docs and drops malformed segments", () => {
  const doc = normalizeRunDoc({
    nodes: { a: { status: "done", segments: [
      { attempt: 1, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:05.000Z", endReason: "done" },
      { bad: true }, null,
    ] } as never },
  })!;
  expect(doc.runId).toBeNull();
  expect(doc.startedAt).toBeNull();
  expect(doc.nodes.a.segments).toEqual([{ attempt: 1, startedAt: "2026-01-01T00:00:00.000Z", endedAt: "2026-01-01T00:00:05.000Z", endReason: "done" }]);
});

it("caps a node's segments at 100, dropping the oldest", () => {
  const rec = normalizeNodeRec({ attempt: 1 }, "n");
  for (let i = 0; i < 150; i++) {
    openSegmentFor(rec, new Date(1_000 + i).toISOString());
    closeSegment(rec, "done", new Date(1_500 + i).toISOString());
  }
  expect(rec.segments).toHaveLength(100);
  expect(rec.segmentsTruncated).toBe(true);
  expect(openSegment(rec)).toBeUndefined();
  expect(rec.segments.at(-1)!.startedAt).toBe(new Date(1_149).toISOString());
});

it("clamps a skewed end time to zero duration instead of a negative bar", () => {
  const rec = normalizeNodeRec({ attempt: 1 }, "n");
  openSegmentFor(rec, "2026-01-01T00:00:10.000Z");
  closeSegment(rec, "paused", "2026-01-01T00:00:00.000Z");
  expect(rec.segments[0]).toMatchObject({ endedAt: "2026-01-01T00:00:10.000Z", endReason: "paused" });
});
