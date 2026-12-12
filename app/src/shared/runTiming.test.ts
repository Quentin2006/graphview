import { expect, it } from "vitest";
import { activeSegmentMs, nodeTiming } from "./runTiming.ts";

const t = (s: number) => new Date(s).toISOString();

it("sums closed segments and counts the open one up to now", () => {
  expect(activeSegmentMs([
    { attempt: 1, startedAt: t(1_000), endedAt: t(4_000) },
    { attempt: 1, startedAt: t(10_000) },
  ], 15_000)).toBe(3_000 + 5_000);
});

it("ignores malformed segments and clamps a skewed end to zero", () => {
  expect(activeSegmentMs([
    { attempt: 1, startedAt: "not a date", endedAt: t(4_000) },
    { attempt: 1, startedAt: t(10_000), endedAt: t(5_000) },
  ], 20_000)).toBe(0);
});

it("splits elapsed time into active and waiting", () => {
  // Started at 0, worked 0-10s and 30-40s (now), still running at 60s: 20s active, 40s waiting.
  const timing = nodeTiming({
    startedAt: t(0),
    segments: [
      { attempt: 1, startedAt: t(0), endedAt: t(10_000), endReason: "paused" },
      { attempt: 1, startedAt: t(30_000) },
    ],
  }, 40_000);
  expect(timing).toEqual({ activeMs: 20_000, waitingMs: 20_000, approximate: false });
});

it("uses finishedAt once the node is done and marks a truncated history approximate", () => {
  const timing = nodeTiming({
    startedAt: t(0), finishedAt: t(100_000), segmentsTruncated: true,
    segments: [{ attempt: 1, startedAt: t(0), endedAt: t(25_000), endReason: "done" }],
  }, 999_000);
  expect(timing).toEqual({ activeMs: 25_000, waitingMs: 75_000, approximate: true });
});

it("returns null for a node that never started", () => {
  expect(nodeTiming({ segments: [] }, 1_000)).toBeNull();
});
