// Deterministic validated e2e graph templates. Raw legacy/invalid examples deliberately stay
// outside VALID_SCENARIOS so callers cannot accidentally run them.
import type { Graph, GraphNode, GraphEdge, ConditionRoute } from "../../src/shared/types.ts";
import { validateGraph } from "../../src/shared/validate.ts";

const agent = (id: string, plan: string, files: string[], extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${plan.replaceAll("\n", "\\n")}`, input: { files: [] }, output: { files, summary: true }, ...extra,
});
const condition = (id: string, routes: ConditionRoute[], def?: string): GraphNode => ({
  id, title: id, prompt: "", input: { files: [] }, output: { files: [], summary: true }, kind: "condition",
  condition: { routes, ...(def ? { default: def } : {}) },
});
const join = (id: string, spec: NonNullable<GraphNode["join"]>, files: string[], input: string[] = []): GraphNode => ({
  id, title: id, prompt: spec.mode === "merge-all" ? "" : spec.pickBy === "user" ? "DIRECTIVE: ASKOPT Which branch?|user-a,user-b; PICK user-a|User chose A; SUBMIT" : "DIRECTIVE: PICK pick-b|Prefer B; SUBMIT", input: { files: input }, output: { files, summary: true }, kind: "join", join: spec,
});
const milestone = (id: string): GraphNode => ({ id, title: id, prompt: "DIRECTIVE: VERDICT approve|Fixture outputs verified", input: { files: [] }, output: { files: [], summary: true }, kind: "milestone" });
const edge = (from: string, to: string, label: string): GraphEdge => ({ from, to, label });
const fork = (from: string, to: string, label: string): GraphEdge => ({ from, to, label, fork: true });
const route = (from: string, to: string, label: string, name: string): GraphEdge => ({ from, to, label, route: name });
const graph = (name: string, goal: string, nodes: GraphNode[], edges: GraphEdge[]): Graph => ({ name, goal, version: 1, nodes, edges });
const write = (id: string, file: string, text: string, input: string[] = []) => agent(id, `WRITE ${file}|${text}; SUBMIT`, [file], { input: { files: input } });

export const qaHandoff = graph("qa-handoff", "Hand a result through a linear chain", [
  write("seed", "seed.md", "# Seed\nA benign deterministic seed.\n"),
  write("draft", "draft.md", "# Draft\nBuilt from the seed.\n", ["seed.md"]),
  write("review", "review.md", "# Review\nReviewed draft.\n", ["draft.md"]), milestone("review-gate"),
], [edge("seed", "draft", "seed.md"), edge("draft", "review", "draft.md"), edge("review", "review-gate", "review.md")]);

export const qaStableRun = graph("qa-stable-run", "Exercise running and held node lifecycle", [
  write("stable", "stable.md", "# Stable\nDone.\n"),
  agent("held", "WRITE held.md|# Held\nA benign result.\n; SUBMIT", ["held.md"], { output: { files: ["held.md"], summary: true, check: "test -f held-marker || { touch held-marker; exit 1; }" } }),
  milestone("review"),
], [edge("stable", "review", "stable.md"), edge("held", "review", "held.md")]);

export const qaQuestion = graph("qa-question", "Ask and incorporate a user response", [
  agent("asker", "ASKOPT Which colour?|blue,red; WRITE ask.md|# Question\nPlease choose a colour.\n; SUBMIT", ["ask.md"]),
  write("answer", "answer.md", "# Answer\nThe selected colour is recorded.\n", ["ask.md"]), milestone("review"),
], [edge("asker", "answer", "ask.md"), edge("answer", "review", "answer.md")]);

export const qaRetry = graph("qa-retry", "Retry a benign output check", [
  agent("retry", "WRITE retry.md|# Retry\nA deterministic result.\n; SUBMIT", ["retry.md"], { output: { files: ["retry.md"], summary: true, check: "test -f retry-marker || { touch retry-marker; exit 1; }" } }),
  milestone("review"),
], [edge("retry", "review", "retry.md")]);

export const qaLoop = graph("qa-loop", "Repeat a build until the condition passes", [
  write("plan", "plan.md", "# Plan\nA small benign plan.\n"),
  write("build", "build.md", "# Build\nA deterministic build note.\n", ["plan.md"]),
  { ...condition("gate", [{ name: "pass", description: "build is acceptable" }, { name: "again", description: "repeat the build" }], "pass"), prompt: "DIRECTIVE: ROUTE again|Repeat the build once; ROUTE pass|Build is acceptable" },
  write("finish", "finish.md", "# Finish\nCompleted.\n", ["build.md"]), milestone("review"),
], [edge("plan", "build", "plan.md"), edge("build", "gate", "build.md"), route("gate", "finish", "pass", "pass"), route("gate", "build", "again", "again"), edge("finish", "review", "finish.md")]);

export const qaSkipConvergence = graph("qa-skip-convergence", "Exercise conditional skip and convergence", [
  write("seed", "seed.md", "# Seed\nBase note.\n"),
  { ...condition("gate", [{ name: "pass", description: "continue" }, { name: "skip", description: "skip the optional step" }], "pass"), prompt: "DIRECTIVE: ROUTE skip|Optional work not needed" },
  write("finish", "finish.md", "# Finish\nOptional step complete.\n", ["seed.md"]),
  write("converge", "converge.md", "# Converged\nSeed and optional result combined.\n", ["seed.md"]), milestone("review"),
], [edge("seed", "gate", "seed.md"), route("gate", "finish", "continue", "pass"), route("gate", "converge", "skip", "skip"), edge("finish", "converge", "finish.md"), edge("seed", "converge", "seed.md"), edge("converge", "review", "converge.md")]);

export const qaMergeAll = graph("qa-merge-all", "Merge both fork branches", [
  write("seed", "seed.md", "# Seed\nShared input.\n"),
  write("left", "left.md", "# Left\nLeft branch.\n", ["seed.md"]), write("right", "right.md", "# Right\nRight branch.\n", ["seed.md"]),
  join("merge", { mode: "merge-all" }, ["left.md", "right.md"], ["left.md", "right.md"]), milestone("review"),
], [fork("seed", "left", "seed.md"), fork("seed", "right", "seed.md"), edge("left", "merge", "left.md"), edge("right", "merge", "right.md"), edge("merge", "review", "left.md + right.md")]);

export const qaPick = graph("qa-pick", "Exercise agent-picked and user-picked fork joins", [
  write("plan-a", "plan-a.md", "# Plan A\nCandidate A.\n"),
  write("pick-a", "choice-a.md", "# Choice A\nA candidate.\n", ["plan-a.md"]), write("pick-b", "choice-b.md", "# Choice B\nB candidate.\n", ["plan-a.md"]),
  join("agent-pick", { mode: "pick-one", pickBy: "agent", criteria: "prefer the concise candidate" }, ["choice-b.md"], ["choice-a.md", "choice-b.md"]), milestone("agent-review"),
  write("plan-b", "plan-b.md", "# Plan B\nSecond candidate set.\n"),
  write("user-a", "user-a.md", "# User Candidate A\nCandidate.\n", ["plan-b.md"]), write("user-b", "user-b.md", "# User Candidate B\nCandidate.\n", ["plan-b.md"]),
  join("user-pick", { mode: "pick-one", pickBy: "user" }, ["user-a.md"], ["user-a.md", "user-b.md"]), milestone("user-review"),
], [fork("plan-a", "pick-a", "plan-a.md"), fork("plan-a", "pick-b", "plan-a.md"), edge("pick-a", "agent-pick", "choice-a.md"), edge("pick-b", "agent-pick", "choice-b.md"), edge("agent-pick", "agent-review", "agent-choice.md"), fork("plan-b", "user-a", "plan-b.md"), fork("plan-b", "user-b", "plan-b.md"), edge("user-a", "user-pick", "user-a.md"), edge("user-b", "user-pick", "user-b.md"), edge("user-pick", "user-review", "user-choice.md")]);

export const qaMilestone = graph("qa-milestone", "Gate a later stage on a milestone", [
  write("seed", "seed.md", "# Seed\nApproved benign seed.\n"), milestone("review-gate"), write("finish", "finish.md", "# Finish\nDone after review.\n", ["seed.md"]),
], [edge("seed", "review-gate", "seed.md"), edge("review-gate", "finish", "seed.md")]);

export const qaApprovalGate = graph("qa-approval-gate", "Route an approval gate", [
  write("inspect", "inspect.md", "# Inspection\nHarmless deterministic inspection.\n"),
  condition("gate", [{ name: "approved", description: "approve the result" }, { name: "changes", description: "request a benign change" }], "approved"),
  write("fix", "fix.md", "# Change\nA harmless requested adjustment.\n", ["inspect.md"]), milestone("review"),
], [edge("inspect", "gate", "inspect.md"), route("gate", "review", "approved", "approved"), route("gate", "fix", "changes", "changes"), edge("fix", "review", "fix.md")]);

export const qaParallelism = qaMergeAll;
export const qaSecondProposal = qaLoop;

// Old persisted contract: loadGraph marks it legacy; never start or validate it.
export const qaLegacy: Record<string, unknown> = {
  name: "qa-legacy", goal: "A legacy graph shown read-only", version: 1, parallelCap: 4,
  nodes: [
    { id: "run", title: "Legacy command", prompt: "", command: "npm test", timeoutSec: 60, input: { files: [] }, output: { files: ["build.log"], summary: true } },
    { id: "gate", title: "Legacy gate", prompt: "", kind: "condition", condition: { routes: [{ name: "ok", description: "exit zero", exitCodes: [0] }, { name: "bad", description: "nonzero", match: "^bad" }] }, input: { files: [] }, output: { files: [], summary: true } },
    { id: "review", title: "Legacy review", prompt: "", kind: "milestone", milestone: { approve: true, scope: "main" }, input: { files: [] }, output: { files: [], summary: true } },
  ], edges: [{ from: "run", to: "gate", label: "build" }, { from: "gate", to: "review", label: "review" }],
};

export const qaInvalid: Record<string, unknown> = {
  name: "qa-invalid", goal: "A graph intentionally rejected by validation", version: 1,
  nodes: [
    { id: "dup", title: "Duplicate one", prompt: "", input: { files: [] }, output: { files: ["a.md"], summary: true } },
    { id: "dup", title: "Duplicate two", prompt: "", input: { files: [] }, output: { files: ["a.md"], summary: true } },
    { id: "milestone", title: "Bad milestone", prompt: "", kind: "milestone", input: { files: [] }, output: { files: ["b.md"], summary: true } },
    { id: "join", title: "Bad join", prompt: "", kind: "join", join: { mode: "pick-one" }, input: { files: [] }, output: { files: [], summary: true } },
  ], edges: [{ from: "dup", to: "missing", label: "dangling" }, { from: "dup", to: "milestone", label: "wrong route", route: "not-a-condition" }],
};

export function validateScenarios(): Record<string, { ok: boolean; errors: string[] }> {
  return Object.fromEntries(Object.entries(VALID_SCENARIOS).map(([name, g]) => {
    const result = validateGraph(g);
    return [name, result.ok ? { ok: true, errors: [] } : { ok: false, errors: result.errors }];
  }));
}
export const VALID_SCENARIOS: Record<string, Graph> = {
  "qa-handoff": qaHandoff, "qa-stable-run": qaStableRun, "qa-question": qaQuestion, "qa-retry": qaRetry,
  "qa-loop": qaLoop, "qa-skip-convergence": qaSkipConvergence, "qa-merge-all": qaMergeAll, "qa-pick": qaPick,
  "qa-milestone": qaMilestone, "qa-approval-gate": qaApprovalGate, "qa-parallelism": qaParallelism, "qa-second-proposal": qaSecondProposal,
};
export const RAW_CONTRACTS: Record<string, Record<string, unknown>> = { "qa-legacy": qaLegacy, "qa-invalid": qaInvalid };
