// Run timing: runId/startedAt minting, segment open/close across the lifecycle, normalization and the cap.
import { afterEach, expect, it, vi } from "vitest";
import { agent, deliveryFixture, graphOf, until } from "../testing/delivery.ts";
import { closeSegment, normalizeNodeRec, normalizeRunDoc, openSegment, openSegmentFor } from "./run.ts";

let fixture: ReturnType<typeof deliveryFixture>;
afterEach(async () => { await fixture?.dispose(); vi.unstubAllEnvs(); });

/** A node that declares an output it never writes: its submission raises a contract violation. */
const broken = (id = "bad") => agent(id, "SUBMIT", ["missing.txt"]);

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

it("stop closes the running node's segment so the resumed attempt starts a new one", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "BASH sleep 30; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  const running = await until("a running with an open segment", async () => {
    const v = await fixture.view();
    return v.nodes.a.status === "running" && openSegment({ segments: v.nodes.a.segments ?? [] }) ? v : undefined;
  });
  expect(running.nodes.a.segments).toHaveLength(1);

  expect(await fixture.engine.run.stopNode("delivery", "a")).toEqual({ ok: true });
  const stopped = await fixture.view();
  expect(stopped.nodes.a).toMatchObject({ status: "waiting", stopped: true });
  expect(stopped.nodes.a.segments).toHaveLength(1);
  expect(stopped.nodes.a.segments![0]).toMatchObject({ attempt: 1, endReason: "paused" });
  expect(stopped.nodes.a.segments![0]!.endedAt).toBeDefined();
  expect(openSegment({ segments: stopped.nodes.a.segments ?? [] })).toBeUndefined();
}, 60_000);

it("renews the run id after Finish and after Reset", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "WRITE a.txt|A; SUBMIT", ["a.txt"])]));
  await fixture.open();
  await fixture.start();
  const first = (await fixture.done()).runId!;
  expect(typeof first).toBe("string");

  expect((await fixture.post("/finish", { force: true })).status).toBe(200);
  expect((await fixture.post("/reopen")).status).toBe(200);
  await fixture.start();
  const afterFinish = await until("new run id after finish", async () => {
    const v = await fixture.view();
    return v.runId && v.runId !== first ? v : undefined;
  });
  expect(afterFinish.runId).not.toBe(first);
  await fixture.done();

  expect((await fixture.post("/run/reset", { force: true })).status).toBe(200);
  await fixture.start();
  const afterReset = await until("new run id after reset", async () => {
    const v = await fixture.view();
    return v.runId && v.runId !== afterFinish.runId ? v : undefined;
  });
  expect(afterReset.runId).not.toBe(afterFinish.runId);
  await fixture.done();
}, 90_000);

it("closes a raise's segment instead of leaving it open, and a retry opens a new one", async () => {
  fixture = deliveryFixture(graphOf([broken()]));
  await fixture.open();
  await fixture.start();
  await fixture.inbox("bad", "raise");
  const held = await fixture.done();
  expect(held.nodes.bad.status).toBe("held");
  expect(held.nodes.bad.segments).toHaveLength(1);
  expect(held.nodes.bad.segments![0]).toMatchObject({ endReason: "needs-user" });
  expect(held.nodes.bad.segments![0]!.endedAt).toBeDefined();
  expect(openSegment({ segments: held.nodes.bad.segments! })).toBeUndefined();

  expect((await fixture.post("/nodes/bad/retry", { fresh: true })).status).toBe(200);
  // The retried attempt gets its own segment (the held one stays closed); it re-raises, so wait for that.
  const retried = await until("a second segment after retry", async () => {
    const v = await fixture.view();
    const segs = v.nodes.bad.segments ?? [];
    return segs.length === 2 && segs[1]!.endedAt ? v : undefined;
  });
  const [first, second] = retried.nodes.bad.segments!;
  expect(first).toMatchObject({ endReason: "needs-user" });
  expect(second!.startedAt >= first!.endedAt!).toBe(true);
  expect(second).toMatchObject({ endReason: "needs-user" });
}, 60_000);

it("closes an in-flight segment as interrupted when the engine restarts", async () => {
  fixture = deliveryFixture(graphOf([agent("a", "ASK wait; ASK confirm preserved; SUBMIT")]));
  await fixture.open();
  await fixture.start();
  await fixture.inbox("a", "question");
  const before = (await fixture.view()).nodes.a.segments!;
  expect(before).toHaveLength(1);
  expect(before[0]!.endedAt).toBeUndefined();

  await fixture.close(); // the process died mid-attempt
  await fixture.open(); // reconcile recovers the running node
  const after = await until("interrupted then reopened", async () => {
    const segs = (await fixture.view()).nodes.a.segments ?? [];
    return segs.length === 2 ? segs : undefined;
  });
  expect(after[0]).toMatchObject({ endReason: "interrupted" });
  expect(after[0]!.endedAt).toBeDefined();
  expect(after[1]!.endedAt).toBeUndefined();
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
