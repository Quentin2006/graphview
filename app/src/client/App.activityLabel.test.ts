// @vitest-environment jsdom
// A start-gate hold has no taskId: the Activity row must not call it a held command.
import { describe, expect, it } from "vitest";
import type { LiveInboxItem } from "../shared/runstate.ts";
import { heldRowPrefix } from "./App.tsx";

const held = (over: Partial<LiveInboxItem>): LiveInboxItem => ({
  id: "held-start-a-1", kind: "held", node: "a", conversationId: 1, taskId: null, text: "gate", resolved: false, ...over,
});

describe("activity row label for held items", () => {
  it("labels a start gate separately from a held command or merge", () => {
    expect(heldRowPrefix(held({}))).toBe("Held at start: ");
    expect(heldRowPrefix(held({ taskId: 7 }))).toBe("Held command: ");
    expect(heldRowPrefix(held({ taskId: 7, reason: "graph PR merge" }))).toBe("Held merge: ");
    expect(heldRowPrefix(undefined)).toBe("");
    expect(heldRowPrefix(held({ kind: "question" }))).toBe("");
  });
});
