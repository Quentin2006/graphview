import { describe, expect, it } from "vitest";
import type { Block } from "./timeline.ts";
import { blockText, findMatches, outlineEntries, stepMatch } from "./conversationNav.ts";

const user = (id: string, text: string): Block => ({ kind: "user", id, text });
const ai = (id: string, text: string): Block => ({ kind: "ai", id, text });
const sys = (id: string, text: string): Block => ({ kind: "sys", id, text });
const steps: Block = {
  kind: "steps", id: "s1", running: false, toolNames: ["read"], toolCount: 1,
  steps: [{ kind: "tool", id: "t1", name: "read", summary: "Read a file", status: "done", tool: "read", path: "src/a.ts", output: "hello world" }],
};
const action: Block = {
  kind: "action", id: "a1",
  action: { id: "x", time: "2026-01-01T10:00:00Z", tool: "pause_run", title: "Paused run", reasoning: "budget", details: "" },
};

describe("blockText", () => {
  it("covers every block kind", () => {
    expect(blockText(user("u", "question"))).toBe("question");
    expect(blockText(ai("a", "answer"))).toBe("answer");
    expect(blockText(sys("s", "note"))).toBe("note");
    expect(blockText(steps)).toContain("src/a.ts");
    expect(blockText(steps)).toContain("hello world");
    expect(blockText(action)).toBe("Paused run\nbudget");
    expect(blockText({ kind: "raised", id: "r", text: "Raised: build - max-attempts" })).toBe("Raised: build - max-attempts");
  });
});

describe("findMatches", () => {
  const blocks = [user("u", "Fix the Lint config"), ai("a", "lint is fixed"), sys("s", "done")];

  it("matches case-insensitively and returns block indexes", () => {
    expect(findMatches(blocks, "lint")).toEqual([0, 1]);
    expect(findMatches(blocks, "FIXED")).toEqual([1]);
  });

  it("matches nothing for a blank query or no hit", () => {
    expect(findMatches(blocks, "  ")).toEqual([]);
    expect(findMatches(blocks, "missing")).toEqual([]);
  });
});

describe("outlineEntries", () => {
  it("lists only user messages, first line, truncated", () => {
    const long = "a".repeat(100);
    const entries = outlineEntries([user("u1", "first\nsecond"), ai("a", "reply"), user("u2", long)]);
    expect(entries.map((e) => e.index)).toEqual([0, 2]);
    expect(entries[0]!.label).toBe("first");
    expect(entries[1]!.label).toHaveLength(80);
    expect(entries[1]!.label.endsWith("…")).toBe(true);
  });
});

describe("stepMatch", () => {
  it("wraps forwards and backwards", () => {
    expect(stepMatch([2, 5, 9], 5, 1)).toBe(9);
    expect(stepMatch([2, 5, 9], 9, 1)).toBe(2);
    expect(stepMatch([2, 5, 9], 2, -1)).toBe(9);
  });

  it("starts at the first or last match when there is no current one", () => {
    expect(stepMatch([2, 5], -1, 1)).toBe(2);
    expect(stepMatch([2, 5], -1, -1)).toBe(5);
    expect(stepMatch([], 0, 1)).toBe(-1);
  });
});
