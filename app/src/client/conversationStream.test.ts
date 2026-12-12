import { describe, expect, it } from "vitest";
import type { StreamEvent } from "../shared/arch.ts";
import { applyStreamEvent, initialConversationStreamState } from "./conversationStream.ts";

const snap = (seq: number, epoch = "e1"): StreamEvent => ({ type: "snapshot", items: [], busy: false, epoch, seq });
const item = (id: string, text: string, seq: number): StreamEvent => ({ type: "item", item: { id, kind: "ai", text }, seq });
const delta = (id: string, text: string, seq: number): StreamEvent => ({ type: "delta", id, text, seq });

describe("applyStreamEvent", () => {
  it("applies events in order and ignores duplicates", () => {
    let s = applyStreamEvent(initialConversationStreamState(), snap(0));
    s = applyStreamEvent(s, item("a", "x", 1));
    s = applyStreamEvent(s, delta("a", "y", 2));
    s = applyStreamEvent(s, delta("a", "y", 2)); // replayed
    s = applyStreamEvent(s, { type: "busy", busy: true, seq: 3 });
    expect(s.items).toEqual([{ id: "a", kind: "ai", text: "xy" }]);
    expect(s.busy).toBe(true);
    expect(s.lastSeq).toBe(3);
    expect(s.stale).toBe(false);
  });

  it("accepts a coalesced frame's seq range as contiguous, not a hole", () => {
    let s = applyStreamEvent(initialConversationStreamState(), snap(0));
    s = applyStreamEvent(s, item("a", "x", 1));
    // The sender merged deltas 2 and 3 into one payload: seq 3, fromSeq 2.
    s = applyStreamEvent(s, { type: "delta", id: "a", text: "yz", seq: 3, fromSeq: 2 });
    expect(s.stale).toBe(false);
    expect(s.lastSeq).toBe(3);
    expect(s.items).toEqual([{ id: "a", kind: "ai", text: "xyz" }]);
  });

  it("marks a sequence hole stale but keeps applying", () => {
    let s = applyStreamEvent(initialConversationStreamState(), snap(0));
    s = applyStreamEvent(s, item("a", "x", 3));
    expect(s.stale).toBe(true);
    expect(s.items).toHaveLength(1);
    // A later snapshot clears the flag and replaces the state.
    s = applyStreamEvent(s, snap(9));
    expect(s.stale).toBe(false);
    expect(s.items).toEqual([]);
    expect(s.lastSeq).toBe(9);
  });

  it("reset drops sequence tracking until the next snapshot", () => {
    let s = applyStreamEvent(initialConversationStreamState(), snap(5, "e1"));
    s = applyStreamEvent(s, { type: "reset", seq: 5 });
    expect(s.lastSeq).toBe(-1);
    expect(s.epoch).toBeNull();
    // Old items stay on screen; the snapshot that follows replaces them.
    s = applyStreamEvent(s, snap(0, "e2"));
    expect(s.epoch).toBe("e2");
    expect(s.lastSeq).toBe(0);
  });

  it("removes items and only appends deltas to ai items", () => {
    let s = applyStreamEvent(initialConversationStreamState(), snap(0));
    s = applyStreamEvent(s, { type: "item", item: { id: "u", kind: "user", text: "hi" }, seq: 1 });
    s = applyStreamEvent(s, delta("u", "!", 2));
    s = applyStreamEvent(s, { type: "remove", id: "u", seq: 3 });
    expect(s.items).toEqual([]);
  });
});
