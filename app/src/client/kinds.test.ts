import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { nodeKind, analyzeWorkspaces } from "../shared/validate.ts";
import { attemptLabel, branchTint, edgeStroke, joinModeLabel, kindCardDetail, kindGlyph, kindLabel, parseCommitRequest, shortHash } from "./kinds.ts";

const n = (extra: Partial<GraphNode> = {}): GraphNode => ({
  id: "x", title: "X", prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...extra,
});

describe("kind helpers", () => {
  it("defaults to agent and labels effective kinds", () => {
    expect(nodeKind(n())).toBe("agent");
    expect(kindLabel(n())).toBe("Agent");
    expect(kindLabel(n({ kind: "command" }))).toBe("Command");
    expect(kindGlyph(n())).toBe("");
    expect(kindGlyph(n({ kind: "command" }))).toBe("$");
    expect(kindGlyph(n({ kind: "join" }))).toBe("⑃");
    expect(kindGlyph(n({ kind: "milestone" }))).toBe("⚑");
  });

  it("card details are short and fixed width", () => {
    expect(kindCardDetail(n())).toBe("");
    expect(kindCardDetail(n({ kind: "command", command: "npm test" }))).toBe("npm test");
    expect(kindCardDetail(n({ kind: "join", join: { mode: "merge-all" } }))).toBe("merge all");
    expect(kindCardDetail(n({ kind: "join", join: { mode: "pick-one", pickBy: "user" } }))).toBe("pick one");
    expect(joinModeLabel(n({ kind: "join", join: { mode: "pick-one", pickBy: "user" } }))).toBe("pick one · by user");
  });

  it("attempt label only for retries", () => {
    expect(attemptLabel(n(), null)).toBe("attempt 1 of 5");
    expect(attemptLabel(n({ kind: "join", join: { mode: "merge-all" } }), null)).toBe("attempt 1 of 5");
    expect(attemptLabel(n({ kind: "command", command: "true" }), null)).toBeNull();
    expect(attemptLabel(n({ kind: "milestone", milestone: {} }), null)).toBeNull();
    expect(attemptLabel(n({ maxAttempts: 3 }), null)).toBe("attempt 1 of 3");
    expect(attemptLabel(n({ maxAttempts: 1 }), null)).toBeNull();
    expect(attemptLabel(n({ maxAttempts: 3 }), { status: "running", conversationId: null, attempt: 2, maxAttempts: 3 })).toBe("attempt 2 of 3");
  });

  it("fork edges use accent stroke; dashed is independent", () => {
    expect(edgeStroke(false, false).stroke).toBe("var(--edge)");
    expect(edgeStroke(true, false).stroke).toContain("var(--accent)");
    expect(edgeStroke(true, false).dash).toBeUndefined();
    expect(edgeStroke(true, true).stroke).toBe("var(--accent)");
  });

  it("branch tint is stable per branch and empty for main", () => {
    const graph: Graph = {
      name: "t", goal: "", version: 1, parallelCap: 2,
      nodes: [n({ id: "a" }), n({ id: "b" }), n({ id: "c" }), n({ id: "j", kind: "join", join: { mode: "merge-all" } })],
      edges: [
        { from: "a", to: "b", label: "", fork: true }, { from: "a", to: "c", label: "", fork: true },
        { from: "b", to: "j", label: "" }, { from: "c", to: "j", label: "" },
      ],
    };
    const a = analyzeWorkspaces(graph);
    expect(branchTint("main", a)).toBe("");
    expect(branchTint("a/b", a)).toBe("var(--accent)");
    expect(branchTint("a/c", a)).toBe("var(--done)");
    expect(branchTint("a/b", a)).toBe(branchTint("a/b", a));
  });

  it("parses held milestone commit text", () => {
    const { message, files } = parseCommitRequest("feat: add join\n\n- src/a.ts\n- src/b.ts\n");
    expect(message).toBe("feat: add join");
    expect(files).toEqual(["src/a.ts", "src/b.ts"]);
    expect(shortHash("0123456789abcdef")).toBe("01234567");
  });
});
