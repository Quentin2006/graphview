import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { nodeKind, analyzeWorkspaces } from "../shared/validate.ts";
import { attemptLabel, branchTint, edgeStroke, joinModeLabel, kindCardDetail, kindGlyph, kindLabel, milestoneSpecLabel, outputTail, parseCommitRequest, pickByLabel, pickQuestionOptions, questionOptions, shortHash } from "./kinds.ts";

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
    expect(kindCardDetail(n({ kind: "milestone", milestone: { approve: true, scope: "working-tree" } }))).toBe("commit");
  });

  it("explains who picks in a pick-one join", () => {
    const user = n({ kind: "join", join: { mode: "pick-one", pickBy: "user" } });
    const agent = n({ kind: "join", join: { mode: "pick-one", pickBy: "agent", criteria: "fewest deps" } });
    const merge = n({ kind: "join", join: { mode: "merge-all" } });
    expect(joinModeLabel(user)).toBe("pick one · by user");
    expect(joinModeLabel(agent)).toBe("pick one · by agent");
    expect(joinModeLabel(merge)).toBe("merge all");
    expect(joinModeLabel(n())).toBe("");
    expect(pickByLabel(user)).toBe("you pick");
    expect(pickByLabel(agent)).toBe("agent picks");
    expect(pickByLabel(merge)).toBe("");
    expect(pickByLabel(n())).toBe("");
    // Old joins without a `join` spec still read as merge-all.
    expect(joinModeLabel(n({ kind: "join" }))).toBe("merge all");
  });

  it("labels milestone approval and scope, including defaults", () => {
    expect(milestoneSpecLabel(n())).toBe("");
    expect(milestoneSpecLabel(n({ kind: "milestone" }))).toBe("no approval · graph outputs");
    expect(milestoneSpecLabel(n({ kind: "milestone", milestone: {} }))).toBe("no approval · graph outputs");
    expect(milestoneSpecLabel(n({ kind: "milestone", milestone: { approve: true } }))).toBe("approval · graph outputs");
    expect(milestoneSpecLabel(n({ kind: "milestone", milestone: { approve: true, scope: "working-tree" } }))).toBe("approval · working tree");
    expect(milestoneSpecLabel(n({ kind: "milestone", milestone: { scope: "working-tree" } }))).toBe("no approval · working tree");
  });

  it("attempt label only for retries, including old run states", () => {
    expect(attemptLabel(n(), null)).toBe("attempt 1 of 5");
    expect(attemptLabel(n({ kind: "join", join: { mode: "merge-all" } }), null)).toBe("attempt 1 of 5");
    expect(attemptLabel(n({ kind: "command", command: "true" }), null)).toBeNull();
    expect(attemptLabel(n({ kind: "milestone", milestone: {} }), null)).toBeNull();
    expect(attemptLabel(n({ maxAttempts: 3 }), null)).toBe("attempt 1 of 3");
    expect(attemptLabel(n({ maxAttempts: 1 }), null)).toBeNull();
    expect(attemptLabel(n({ maxAttempts: 3 }), { status: "running", conversationId: null, attempt: 2, maxAttempts: 3 })).toBe("attempt 2 of 3");
    // Old run states have no attempt/maxAttempts: fall back to the graph defaults.
    expect(attemptLabel(n({ maxAttempts: 3 }), { status: "done", conversationId: 1 })).toBe("attempt 1 of 3");
    expect(attemptLabel(n({ kind: "command", command: "true", maxAttempts: 3 }), { status: "done", conversationId: null, attempt: 2 })).toBe("attempt 2 of 3");
    expect(attemptLabel(n({ kind: "command", command: "true" }), { status: "done", conversationId: null, exitCode: 0 })).toBeNull();
  });

  it("fork edges use accent stroke; dashed is independent", () => {
    expect(edgeStroke(false, false).stroke).toBe("var(--edge)");
    expect(edgeStroke(true, false).stroke).toContain("var(--accent)");
    expect(edgeStroke(true, false).width).toBeGreaterThan(edgeStroke(false, false).width);
    expect(edgeStroke(true, false).dash).toBeUndefined(); // dashing comes from the source's status
    expect(edgeStroke(true, true).stroke).toBe("var(--accent)");
    expect(edgeStroke(false, true).stroke).toBe("var(--accent)");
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
    // Unknown / old workspaces are untinted rather than colored arbitrarily.
    expect(branchTint(undefined, a)).toBe("");
    expect(branchTint("unknown/ws", a)).toBe("");
    expect(branchTint("a/b", null)).toBe("");

    // Nested branches get their own tints, distinct from the outer branch.
    const nested: Graph = {
      name: "nest", goal: "", version: 1, parallelCap: 4,
      nodes: [n({ id: "root" }), n({ id: "b1" }), n({ id: "b2" }),
        n({ id: "c1" }), n({ id: "c2" }),
        n({ id: "inner", kind: "join", join: { mode: "merge-all" } }),
        n({ id: "outer", kind: "join", join: { mode: "merge-all" } })],
      edges: [
        { from: "root", to: "b1", label: "", fork: true }, { from: "root", to: "b2", label: "", fork: true },
        { from: "b1", to: "c1", label: "", fork: true }, { from: "b1", to: "c2", label: "", fork: true },
        { from: "c1", to: "inner", label: "" }, { from: "c2", to: "inner", label: "" },
        { from: "inner", to: "outer", label: "" }, { from: "b2", to: "outer", label: "" },
      ],
    };
    const na = analyzeWorkspaces(nested);
    expect(na?.workspaceOf.c1).toBe("root/b1/c1");
    expect(branchTint("root/b1", na)).not.toBe(branchTint("root/b1/c1", na));
    expect(branchTint("root/b1/c2", na)).not.toBe(branchTint("root/b1/c1", na));
  });

  it("parses held milestone commit text (zero, one or several files)", () => {
    expect(parseCommitRequest("feat: add join\n\n- src/a.ts\n- src/b.ts\n")).toEqual({ message: "feat: add join", files: ["src/a.ts", "src/b.ts"] });
    expect(parseCommitRequest("fix: one file\nfiles:\n  src/only.ts\n")).toEqual({ message: "fix: one file", files: ["src/only.ts"] });
    expect(parseCommitRequest("chore: empty commit\n")).toEqual({ message: "chore: empty commit", files: [] });
    // Engine approvalText: a zero-file commit is spelled "- (none)".
    expect(parseCommitRequest("chore: empty commit\n\nFiles:\n- (none)")).toEqual({ message: "chore: empty commit", files: [] });
    expect(parseCommitRequest("")).toEqual({ message: "Commit", files: [] });
    expect(parseCommitRequest("Commit message:\n  docs: readme\nFiles:\n* README.md\n")).toEqual({ message: "docs: readme", files: ["README.md"] });
    expect(shortHash("0123456789abcdef")).toBe("01234567");
    expect(shortHash("abc")).toBe("abc");
  });

  it("shows question options from the inbox field or older text", () => {
    expect(questionOptions("Which branch?", ["pick-x", "pick-y"])).toEqual(["pick-x", "pick-y"]);
    expect(questionOptions("Which branch?\nOptions:\n1. pick-x\n2. pick-y\n")).toEqual(["pick-x", "pick-y"]);
    expect(questionOptions("Choose one\nchoices:\n- A\n- B\n")).toEqual(["A", "B"]);
    expect(questionOptions("Which branch?")).toEqual([]);
    expect(questionOptions("")).toEqual([]);
  });

  it("offers branch roots for an old pick-one question without an options field", () => {
    const join = n({ id: "pick", kind: "join", join: { mode: "pick-one", pickBy: "user" } });
    const graph: Graph = {
      name: "p", goal: "", version: 1, parallelCap: 2,
      nodes: [n({ id: "brief" }), n({ id: "try1" }), n({ id: "try2" }), join],
      edges: [
        { from: "brief", to: "try1", label: "", fork: true }, { from: "brief", to: "try2", label: "", fork: true },
        { from: "try1", to: "pick", label: "A" }, { from: "try2", to: "pick", label: "B" },
      ],
    };
    expect(pickQuestionOptions(join, graph, "Which solution?", undefined)).toEqual(["try1", "try2"]);
    expect(pickQuestionOptions(join, graph, "Which?", ["custom"])).toEqual(["custom"]);
    expect(pickQuestionOptions(join, graph, "Which?\nOptions:\n- one\n- two")).toEqual(["one", "two"]);
    expect(pickQuestionOptions(n({ id: "agent" }), graph, "Which?")).toEqual([]);
    expect(pickQuestionOptions(n({ id: "m", kind: "join", join: { mode: "merge-all" } }), graph, "Which?")).toEqual([]);
  });

  it("shows only the tail of a long command output and handles empty output", () => {
    expect(outputTail(undefined)).toBe("");
    expect(outputTail("")).toBe("");
    expect(outputTail("   \n\n")).toBe("");
    expect(outputTail("ok\n")).toBe("ok");
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    const tail = outputTail(lines, 5);
    expect(tail).toBe("line 35\nline 36\nline 37\nline 38\nline 39");
    expect(outputTail("error: exit 1\nmore detail", 20)).toContain("error: exit 1");
  });
});
