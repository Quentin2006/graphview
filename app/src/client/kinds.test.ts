import { describe, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { maxAttemptRaiseIds, type LiveInboxItem, type LiveRunState, type NodeUsage } from "../shared/runstate.ts";
import { nodeKind, analyzeWorkspaces } from "../shared/validate.ts";
import { askOptionsFor, attemptLabel, branchTint, conditionChoice, conditionRouteEdges, conditionRoutesLabel, edgeStroke, formatTokenCount, hasExtraCardLine, joinModeLabel, kindCardDetail, kindGlyph, kindLabel, loopPassLabel, milestoneSpecLabel, outputTail, ownerNodeId, panelInbox, parseCommitRequest, pickByLabel, pickQuestionOptions, questionOptions, routeEdgeState, routeEdgeStyle, shortFileLabel, shortHash, usageAmountLabel, usageLabel, usageTitle } from "./kinds.ts";
import { displayStatus, finishedCount, heldByArchitect, isFinishedStatus, ST } from "./status.ts";

const n = (extra: Partial<GraphNode> = {}): GraphNode => ({
  id: "x", title: "X", prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...extra,
});

describe("kind helpers", () => {
  it("defaults to agent and labels effective kinds", () => {
    expect(nodeKind(n())).toBe("agent");
    expect(kindLabel(n())).toBe("Agent");
    expect(kindLabel({ ...n(), kind: "command" } as unknown as GraphNode)).toBe("command"); // a legacy graph's removed kind is shown as-is
    expect(kindGlyph(n())).toBe("");
    expect(kindGlyph(n({ kind: "join" }))).toBe("⑃");
    expect(kindGlyph(n({ kind: "milestone" }))).toBe("⚑");
    expect(kindLabel(n({ kind: "condition" }))).toBe("Condition");
    expect(kindGlyph(n({ kind: "condition" }))).toBe("◇");
  });

  it("routes a subgraph child's inbox items to the subgraph panel by exact membership", () => {
    const innerGraph: Graph = { name: "inner", goal: "", version: 1, nodes: [n({ id: "leaf" })], edges: [] };
    const midGraph: Graph = { name: "mid", goal: "", version: 1, nodes: [n({ id: "inner", kind: "subgraph", subgraph: { graph: innerGraph, exits: [{ node: "leaf" }] } })], edges: [] };
    const sub = n({ id: "sub", kind: "subgraph", subgraph: { graph: midGraph, exits: [{ node: "inner" }] } });
    const root = n({ id: "sub--inner" });
    const graph: Graph = { name: "g", goal: "", version: 1, nodes: [root, sub], edges: [] };
    const item = (node: string, id: string): LiveInboxItem => ({ id, kind: "question", node, conversationId: 1, taskId: 1, text: id });
    const inbox = [item("sub--inner--leaf", "q-leaf"), item("sub--inner", "q-root"), item("other", "q-other")];
    expect(panelInbox(sub, graph, inbox).map((i) => i.id)).toEqual(["q-leaf"]);
    // The nested subgraph's design id equals the root node's id, but the real node's panel shows only its own items.
    expect(panelInbox(root, graph, inbox).map((i) => i.id)).toEqual(["q-root"]);
  });

  it("routes a race's attempt and join inbox items to the race node's panel", () => {
    const up = n({ id: "up" });
    const work = n({ id: "work", race: 2, input: { files: [] } });
    const graph: Graph = { name: "g", goal: "", version: 1, nodes: [up, work], edges: [{ from: "up", to: "work", label: "x" }] };
    const item = (node: string, id: string): LiveInboxItem => ({ id, kind: "raise", node, conversationId: 1, taskId: 1, text: id });
    const inbox = [item("work--r2", "held-r2"), item("work--racejoin", "q-join"), item("work", "own"), item("other", "other")];
    expect(panelInbox(work, graph, inbox).map((i) => i.id)).toEqual(["held-r2", "q-join", "own"]);
    expect(ownerNodeId(graph, "work--r2")).toBe("work");
    expect(ownerNodeId(graph, "work--racejoin")).toBe("work");
    expect(ownerNodeId(graph, "other")).toBeUndefined();
  });

  it("resolves race attempt ids through the rollup for max-attempts stops and held-by-architect", () => {
    // Live nodes are rollup-keyed, but toView keeps the synthetic attempt/join entries alongside the rollup:
    // "work" is done (join published) while its r2 attempt sits needs-user.
    const nodes: LiveRunState["nodes"] = {
      work: {
        status: "done", conversationId: null,
        race: {
          attempts: [
            { id: "work--r1", status: "failed", checkPassed: false },
            { id: "work--r2", status: "needs-user", checkPassed: false },
          ],
          picked: "work--r2",
        },
      },
      "work--r1": { status: "failed", conversationId: null, kind: "agent" },
      "work--r2": { status: "needs-user", conversationId: null, kind: "agent" },
      "work--racejoin": { status: "done", conversationId: null, kind: "agent" },
    };
    const raise = (id: string, node: string, extra: Partial<LiveInboxItem> = {}): LiveInboxItem =>
      ({ id, kind: "raise", node, conversationId: 1, taskId: null, text: id, reason: "max-attempts", ...extra });
    const inbox: LiveInboxItem[] = [
      raise("raise-r2", "work--r2"),
      raise("raise-r1", "work--r1"),
      raise("raise-join", "work--racejoin"),
      raise("raise-arch", "work--r2", { to: "architect" }),
      raise("raise-done", "work--r2", { resolved: true }),
    ];
    const run: LiveRunState = { status: "done", nodes, inbox };
    // Only the needs-user attempt counts as a stopped node, not the failed attempt, the done join, or an architect-held raise.
    expect(maxAttemptRaiseIds(run)).toEqual(["raise-r2"]);
    // Canvas checks design ids: both the attempt's and the join's architect-held raises land on "work".
    expect([...heldByArchitect(inbox, nodes)]).toEqual(["work"]);
    expect([...heldByArchitect([raise("raise-join-arch", "work--racejoin", { to: "architect" })], nodes)]).toEqual(["work"]);
  });

  it("condition card lists route names and reserves a detail line", () => {
    const cond = n({ kind: "condition", condition: { routes: [{ name: "pass", description: "p" }, { name: "fail", description: "f" }], default: "fail" } });
    expect(conditionRoutesLabel(cond)).toBe("pass, fail");
    expect(kindCardDetail(cond)).toBe("pass, fail");
    const many = n({ kind: "condition", condition: { routes: [{ name: "pass", description: "p" }, { name: "fail", description: "f" }, { name: "retry", description: "r" }, { name: "skip", description: "s" }] } });
    expect(conditionRoutesLabel(many)).toBe("pass, fail +2");
    expect(conditionRoutesLabel(many, true)).toBe("pass, fail, retry, skip");
    expect(hasExtraCardLine(cond)).toBe(true);
    expect(kindCardDetail(n({ kind: "condition" }))).toBe("");
    expect(hasExtraCardLine(n({ kind: "condition" }))).toBe(false);
    expect(conditionRoutesLabel(n())).toBe("");
  });

  it("route edge styles distinguish chosen, untaken and pending routes", () => {
    const chosen = routeEdgeStyle("chosen", false, false);
    const notChosen = routeEdgeStyle("not-chosen", false, false);
    const pending = routeEdgeStyle("pending", false, false);
    expect(chosen.stroke).toBe("var(--accent)");
    expect(notChosen.opacity).toBeLessThan(pending.opacity);
    expect(notChosen.width).toBeLessThan(chosen.width);
    expect(routeEdgeStyle("chosen", true, false)).toEqual(routeEdgeStyle("not-chosen", true, false)); // selection wins
    expect(routeEdgeStyle("pending", false, true).stroke).toContain("var(--accent)"); // fork tint retained
    expect(routeEdgeState("pass", "done", "pass")).toBe("chosen");
    expect(routeEdgeState("fail", "done", "pass")).toBe("not-chosen");
    expect(routeEdgeState("pass", "running", "pass")).toBe("pending");
    expect(routeEdgeState("pass", "done", undefined)).toBe("pending");
    expect(routeEdgeState(undefined, "done", "pass")).toBe("pending");
  });

  it("shows the condition's own chosen route and reason, with a fallback for old runs", () => {
    const live = { status: "done" as const, conversationId: 1, route: "pass", summary: "Old reason" };
    expect(conditionChoice({ ...live, route: undefined })).toBeNull();
    expect(conditionChoice(live)).toEqual({ route: "pass", reason: "Old reason" });
    expect(conditionChoice({ ...live, routeReason: "Checks passed" })).toEqual({ route: "pass", reason: "Checks passed" });
  });

  it("labels each back edge with its own current pass count", () => {
    const edge = { from: "check", to: "draft", label: "", route: "revise" };
    expect(loopPassLabel(edge)).toBe("↶ revise · 0 passes");
    const live = { loopPasses: { draft: 2, prep: 1 } };
    expect(loopPassLabel(edge, live)).toBe("↶ revise · 2 passes");
    expect(loopPassLabel({ ...edge, to: "prep" }, live)).toBe("↶ revise · 1 pass");
  });

  it("groups condition edges by route name", () => {
    const graph: Graph = {
      name: "g", goal: "", version: 1, 
      nodes: [n({ id: "c", kind: "condition", condition: { routes: [{ name: "a", description: "a" }, { name: "b", description: "b" }] } }), n({ id: "x" }), n({ id: "y" })],
      edges: [
        { from: "c", to: "x", label: "", route: "a" },
        { from: "c", to: "y", label: "", route: "a" },
      ],
    };
    expect(conditionRouteEdges(graph, "c")).toEqual({ a: ["x", "y"], b: [] });
  });

  it("skipped is a finished status, never failed or needing attention", () => {
    expect(ST.skipped).toMatchObject({ label: "skipped — route not taken", short: "Skipped" });
    expect(displayStatus("skipped", true)).toBe("skipped");
    expect(displayStatus("failed", true)).toBe("failed");
    expect(isFinishedStatus("skipped")).toBe(true);
    expect(isFinishedStatus("done")).toBe(true);
    expect(isFinishedStatus("failed")).toBe(false);
    expect(finishedCount({ done: 2, skipped: 3, failed: 1 })).toBe(5);
    expect(finishedCount({})).toBe(0);
  });

  it("card details are short and fixed width", () => {
    expect(kindCardDetail(n())).toBe("");
    expect(kindCardDetail(n({ kind: "join", join: { mode: "merge-all" } }))).toBe("merge all");
    expect(kindCardDetail(n({ kind: "join", join: { mode: "pick-one", pickBy: "user" } }))).toBe("pick one");
    expect(kindCardDetail(n({ kind: "milestone" }))).toBe("graph PR");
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

  it("labels a milestone as the graph PR", () => {
    expect(milestoneSpecLabel(n())).toBe("");
    expect(milestoneSpecLabel(n({ kind: "milestone" }))).toBe("graph PR");
  });

  it("shows the current attempt without displaying a limit", () => {
    expect(attemptLabel(null)).toBeNull();
    expect(attemptLabel({ status: "done", conversationId: 1 })).toBeNull();
    expect(attemptLabel({ status: "running", conversationId: 1, attempt: 2 })).toBe("attempt 2");
  });

  it("keeps raised statuses distinct from a generic question or approval", () => {
    expect(displayStatus("held", true)).toBe("held");
    expect(displayStatus("needs-user", true)).toBe("needs-user");
    expect(displayStatus("running", true)).toBe("attention");
    expect(isFinishedStatus("held")).toBe(false);
  });

  it("shortens file labels: strips trailing /** and middle-truncates long paths", () => {
    expect(shortFileLabel("src/a/b.ts")).toBe("src/a/b.ts");
    expect(shortFileLabel("src/foo/**")).toBe("src/foo");
    expect(shortFileLabel("a/**")).toBe("a");
    const long = shortFileLabel("src/very/long/path/to/some/file.ts");
    expect(long).toHaveLength(28);
    expect(long).toContain("…");
    expect(long.startsWith("src/very/long")).toBe(true);
    expect(long.endsWith("file.ts")).toBe(true); // tail (filename) survives truncation
    expect(shortFileLabel("a/very/long/path/that/is/longer/**")).not.toContain("**");
    expect(shortFileLabel("")).toBe("");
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
      name: "t", goal: "", version: 1, 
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
      name: "nest", goal: "", version: 1, 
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
    expect(questionOptions("Which branch?", ["pick-x", "pick-y"])).toEqual([{ id: "pick-x", label: "pick-x" }, { id: "pick-y", label: "pick-y" }]);
    expect(questionOptions("Which branch?\nOptions:\n1. pick-x\n2. pick-y\n")).toEqual([{ id: "pick-x", label: "pick-x" }, { id: "pick-y", label: "pick-y" }]);
    expect(questionOptions("Choose one\nchoices:\n- A\n- B\n")).toEqual([{ id: "A", label: "A" }, { id: "B", label: "B" }]);
    expect(questionOptions("Which branch?")).toEqual([]);
    expect(questionOptions("")).toEqual([]);
  });

  it("normalizes typed, legacy string and mixed ask options to {id,label}", () => {
    expect(askOptionsFor(undefined)).toEqual([]);
    expect(askOptionsFor(null)).toEqual([]);
    expect(askOptionsFor([])).toEqual([]);
    expect(askOptionsFor(["pick-x"])).toEqual([{ id: "pick-x", label: "pick-x" }]);
    expect(askOptionsFor([{ id: "a", label: "Alpha" }])).toEqual([{ id: "a", label: "Alpha" }]);
    expect(askOptionsFor(["x", { id: "y", label: "Why" }])).toEqual([{ id: "x", label: "x" }, { id: "y", label: "Why" }]);
    expect(questionOptions("Which?", [{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }]))
      .toEqual([{ id: "a", label: "Alpha" }, { id: "b", label: "Beta" }]);
    expect(questionOptions("Which?", ["x", { id: "y", label: "Why" }]))
      .toEqual([{ id: "x", label: "x" }, { id: "y", label: "Why" }]);
  });

  it("offers branch roots for an old pick-one question without an options field", () => {
    const join = n({ id: "pick", kind: "join", join: { mode: "pick-one", pickBy: "user" } });
    const graph: Graph = {
      name: "p", goal: "", version: 1, 
      nodes: [n({ id: "brief" }), n({ id: "try1" }), n({ id: "try2" }), join],
      edges: [
        { from: "brief", to: "try1", label: "", fork: true }, { from: "brief", to: "try2", label: "", fork: true },
        { from: "try1", to: "pick", label: "A" }, { from: "try2", to: "pick", label: "B" },
      ],
    };
    expect(pickQuestionOptions(join, graph, "Which solution?", undefined)).toEqual([{ id: "try1", label: "try1" }, { id: "try2", label: "try2" }]);
    expect(pickQuestionOptions(join, graph, "Which?", ["custom"])).toEqual([{ id: "custom", label: "custom" }]);
    expect(pickQuestionOptions(join, graph, "Which?", [{ id: "c1", label: "Choice 1" }])).toEqual([{ id: "c1", label: "Choice 1" }]);
    expect(pickQuestionOptions(join, graph, "Which?", ["x", { id: "y", label: "Why" }])).toEqual([{ id: "x", label: "x" }, { id: "y", label: "Why" }]);
    expect(pickQuestionOptions(join, graph, "Which?\nOptions:\n- one\n- two")).toEqual([{ id: "one", label: "one" }, { id: "two", label: "two" }]);
    expect(pickQuestionOptions(n({ id: "agent" }), graph, "Which?")).toEqual([]);
    expect(pickQuestionOptions(n({ id: "m", kind: "join", join: { mode: "merge-all" } }), graph, "Which?")).toEqual([]);
  });

  it("formats token counts compactly and hides absent/zero amounts", () => {
    expect(formatTokenCount(0)).toBe("0 tok");
    expect(formatTokenCount(999)).toBe("999 tok");
    expect(formatTokenCount(12_400)).toBe("12.4k tok");
    expect(formatTokenCount(1_000_000)).toBe("1M tok");
    expect(formatTokenCount(1_500_000)).toBe("1.5M tok");
    const base = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, costTotal: 0, byModel: {}, known: true };
    expect(usageAmountLabel(base)).toBe("15 tok");
    expect(usageAmountLabel({ ...base, totalTokens: 0 })).toBe("");
    expect(usageAmountLabel({ ...base, known: false })).toBe("");
    expect(usageAmountLabel(undefined)).toBe("");
  });

  it("labels a node's usage, with unknown only when a snapshot was never captured", () => {
    const live = (usage?: NodeUsage) => ({ status: "done" as const, conversationId: 1, ...(usage ? { usage } : {}) });
    const u = { input: 9000, output: 3400, cacheRead: 0, cacheWrite: 0, totalTokens: 12_400, costTotal: 0.01, byModel: {}, known: true };
    expect(usageLabel(null)).toBe("");
    expect(usageLabel(live())).toBe("");
    expect(usageLabel(live({ ...u, totalTokens: 0, known: true }))).toBe("");
    expect(usageLabel(live({ ...u, known: false }))).toBe("usage unknown");
    expect(usageLabel(live(u))).toBe("12.4k tok");
  });

  it("puts catalog cost in the title only, suppressed for subscription providers", () => {
    const model = (costTotal: number) => ({ input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, costTotal });
    const u = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, costTotal: 0.03,
      byModel: { "anthropic/claude-x": model(0.03) }, known: true };
    expect(usageTitle(u)).toContain("150 tokens");
    expect(usageTitle(u)).toContain("~$0.03 catalog cost");
    // Subscription-billed providers: their cost must never appear, even aggregated.
    const sub = { ...u, costTotal: 5, byModel: { "openai-codex/gpt-x": model(5) } };
    expect(usageTitle(sub)).not.toContain("$");
    const copilot = { ...u, costTotal: 5, byModel: { "github-copilot/gpt-x": model(5) } };
    expect(usageTitle(copilot)).not.toContain("$");
    // No per-model breakdown: the aggregate costTotal must not leak either.
    expect(usageTitle({ ...u, costTotal: 5, byModel: {} })).not.toContain("$");
    // Mixed: only the non-suppressed model's cost is shown.
    const mixed = { ...u, costTotal: 5.03, byModel: { "anthropic/claude-x": model(0.03), "openai-codex/gpt-x": model(5) } };
    expect(usageTitle(mixed)).toContain("~$0.03 catalog cost");
    expect(usageTitle(mixed)).not.toContain("5.03");
    expect(usageTitle({ ...u, known: false })).toContain("unknown");
    expect(usageTitle(undefined)).toBe("");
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
