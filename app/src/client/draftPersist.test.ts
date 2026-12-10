import { afterEach, describe, expect, it, vi } from "vitest";
import { createDraftPersist } from "./draftPersist.ts";

const setup = () => {
  const writes: Array<[string, string]> = [];
  return { writes, persist: createDraftPersist((key, value) => writes.push([key, value])) };
};

describe("debounced draft persistence", () => {
  afterEach(() => vi.useRealTimers());

  it("coalesces edits and writes only the latest after the delay", () => {
    vi.useFakeTimers();
    const { writes, persist } = setup();
    persist.schedule("draft:a", "one");
    persist.schedule("draft:a", "two");
    expect(writes).toEqual([]);
    vi.advanceTimersByTime(300);
    expect(writes).toEqual([["draft:a", "two"]]);
  });

  it("flushes the last edit when its owner unmounts inside the debounce window", () => {
    vi.useFakeTimers();
    const { writes, persist } = setup();
    persist.schedule("draft:a", "half-typed");
    persist.flush(); // the panel unmounts before the 300 ms timer fires
    expect(writes).toEqual([["draft:a", "half-typed"]]);
    vi.advanceTimersByTime(300);
    expect(writes).toEqual([["draft:a", "half-typed"]]); // flushed once, not written again
  });

  it("flushes the previous target's edit before the next target is scheduled", () => {
    vi.useFakeTimers();
    const { writes, persist } = setup();
    persist.schedule("draft:graph-a", "for a");
    persist.flush(); // key switch: graph-a's panel is replaced by graph-b's
    persist.schedule("draft:graph-b", "for b");
    persist.flush(); // unmount
    expect(writes).toEqual([["draft:graph-a", "for a"], ["draft:graph-b", "for b"]]);
  });

  it("does not write a cancelled draft", () => {
    vi.useFakeTimers();
    const { writes, persist } = setup();
    persist.schedule("draft:a", "sent");
    persist.cancel(); // empty after a successful send: the saved draft is removed instead
    persist.flush();
    vi.advanceTimersByTime(300);
    expect(writes).toEqual([]);
  });
});
