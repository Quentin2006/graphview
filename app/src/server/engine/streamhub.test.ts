import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../../shared/arch.ts";
import { appendToRing, createReplayRing, parseLastEventId, replayFrom } from "./streamhub.ts";

const busy = (seq: number): StreamEvent => ({ type: "busy", busy: seq % 2 === 0, seq });

describe("parseLastEventId", () => {
  it("splits on the last colon and rejects malformed cursors", () => {
    expect(parseLastEventId("epoch-1:42")).toEqual({ epoch: "epoch-1", seq: 42 });
    expect(parseLastEventId("a:b:7")).toEqual({ epoch: "a:b", seq: 7 });
    expect(parseLastEventId("42")).toBeNull();
    expect(parseLastEventId("epoch:")).toBeNull();
    expect(parseLastEventId("epoch:-1")).toBeNull();
    expect(parseLastEventId("epoch:1.5")).toBeNull();
    expect(parseLastEventId(null)).toBeNull();
  });
});

describe("replayFrom", () => {
  it("returns every event after the cursor", () => {
    const ring = createReplayRing();
    for (let seq = 1; seq <= 5; seq++) appendToRing(ring, busy(seq), 2000, 4 * 1024 * 1024);
    expect(replayFrom(ring, 5, 2)!.map((e) => e.seq)).toEqual([3, 4, 5]);
    expect(replayFrom(ring, 5, 5)).toEqual([]);
  });

  it("returns null when the ring no longer bridges the gap or the cursor is from the future", () => {
    const ring = createReplayRing();
    for (let seq = 3; seq <= 5; seq++) appendToRing(ring, busy(seq), 2000, 4 * 1024 * 1024);
    expect(replayFrom(ring, 5, 1)).toBeNull(); // 2 was evicted
    expect(replayFrom(ring, 5, 6)).toBeNull();
    expect(replayFrom(createReplayRing(), 5, 0)).toBeNull();
  });

  it("evicts oldest events past the caps but keeps the newest", () => {
    const ring = createReplayRing();
    for (let seq = 1; seq <= 10; seq++) appendToRing(ring, busy(seq), 3, 4 * 1024 * 1024);
    expect(ring.entries.map((e) => e.seq)).toEqual([8, 9, 10]);
    const one = createReplayRing();
    appendToRing(one, busy(1), 1, 1); // a single oversized event still goes out
    expect(one.entries.map((e) => e.seq)).toEqual([1]);
  });
});
