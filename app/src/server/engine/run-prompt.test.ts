// Unit tests for the plan context in a node's first message (C1 / BUG-2).
import { describe, expect, it } from "vitest";
import { milestoneResolverInstructions, nodeFirstMessage, nodePrompt } from "./run.ts";
import { joinInstructions } from "./join.ts";
import { graphPrInstructions } from "./milestone.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";

const node = (id: string, title = id, extra: Partial<GraphNode> = {}): GraphNode => ({
  id, title, prompt: "", input: { files: [] }, output: { files: [], summary: true }, ...extra,
});

const graph = (nodes: GraphNode[], edges: Graph["edges"] = [], goal = "Ship the example plan"): Graph => ({
  name: "plan-demo", goal, version: 1, nodes, edges,
});

describe("nodeFirstMessage plan context", () => {
  it("includes the goal, role, neighbors and edge labels", () => {
    const build = node("build", "Build");
    const g = graph(
      [node("plan", "Plan"), build, node("review", "Review")],
      [
        { from: "plan", to: "build", label: "plan contract" },
        { from: "build", to: "review", label: "build output" },
      ],
    );
    const msg = nodeFirstMessage(g, build, [], 1);
    expect(msg).toContain("# Graph plan\nGoal: Ship the example plan");
    expect(msg).toContain('Role: agent — "Build"');
    expect(msg).toContain('Upstream: plan "Plan" (label: plan contract)');
    expect(msg).toContain('Downstream: review "Review" (label: build output)');
    // The existing sections are unchanged and follow the plan block.
    expect(msg).toContain("# Your input contract");
    expect(msg).toContain("# Upstream handoffs");
    expect(msg).toContain("# Your output contract");
  });

  it("shows the node's kind and omits an empty goal without an empty heading", () => {
    const solo = node("solo", "Solo", { kind: "condition" });
    const msg = nodeFirstMessage(graph([solo], [], "  "), solo, [], 1);
    expect(msg).toContain('# Graph plan\nRole: condition — "Solo"\n');
    expect(msg).not.toContain("Goal:");
    expect(msg).not.toContain("Upstream:");
    expect(msg).not.toContain("Downstream:");
  });

  it("shows route names on condition edges into and out of the node", () => {
    const check = node("check", "Check", {
      kind: "condition",
      condition: { routes: [{ name: "pass", description: "ok" }, { name: "fail", description: "bad" }], default: "fail" },
    });
    const g = graph(
      [node("test", "Test"), check, node("fix", "Fix")],
      [
        { from: "test", to: "check", label: "test report" },
        { from: "check", to: "fix", label: "fix handoff", route: "fail" },
      ],
    );
    expect(nodeFirstMessage(g, check, [], 1)).toContain(
      'Downstream: fix "Fix" (route: fail; label: fix handoff)',
    );
    const fix = g.nodes[2]!;
    expect(nodeFirstMessage(g, fix, [], 1)).toContain(
      'Upstream: check "Check" (route: fail; label: fix handoff)',
    );
  });

  it("the milestone resolver prompt cites a granted refs folder and omits it otherwise", () => {
    const m = node("m", "M", { kind: "milestone" });
    const granted = milestoneResolverInstructions(m, "/home/user/data/milestone-resolver/tree", "/home/user/project/.graph/g/refs");
    expect(granted).toContain("/home/user/project/.graph/g/refs/");
    expect(granted).not.toContain(".graph/<graph>/refs/");
    const none = milestoneResolverInstructions(m, "/home/user/data/milestone-resolver/tree", undefined);
    expect(none).not.toContain(".graph/<graph>/refs/");
    expect(none).not.toContain("read tool can open image files");
    expect(none).toContain("# Milestone merge resolver rules");
  });

  it("interpolates launch parameters in the goal, title and prompt, leaving undeclared placeholders", () => {
    const build = node("build", "Build ${target}", { prompt: "Edit ${target}/x.ts and keep ${HOME}" });
    const g = graph([build], [], "Ship ${target}");
    const msg = nodeFirstMessage(g, build, [], 1, undefined, [], { target: "src" });
    expect(msg).toContain("Goal: Ship src");
    expect(msg).toContain('Role: agent — "Build src"');
    expect(nodePrompt(build, undefined, undefined, { target: "src" })).toContain("Edit src/x.ts and keep ${HOME}");
  });

  it("interpolates launch parameters in join and milestone instructions", () => {
    const j = node("j", "J", { kind: "join", join: { mode: "merge-all" } });
    expect(joinInstructions(j, "Join ${target}", { target: "src" })).toContain("Join src");
    expect(graphPrInstructions("Review ${target}", { target: "src" })).toContain("Review src");
    const m = node("m", "M", { kind: "milestone", prompt: "Milestone ${target}" });
    expect(milestoneResolverInstructions(m, "/home/user/data/milestone-resolver/tree", undefined, { target: "src" }))
      .toContain("Milestone src");
  });

  it("handles a graph with no edges and no goal", () => {
    const only = node("only", "Only", { kind: "milestone" });
    const msg = nodeFirstMessage(graph([only], [], ""), only, [], 2);
    expect(msg).toContain('# Graph plan\nRole: milestone — "Only"');
    expect(msg).not.toMatch(/# Graph plan\n\n/);
    expect(msg).not.toContain("Goal:");
    expect(msg).not.toContain("Upstream:");
    expect(msg).not.toContain("Downstream:");
  });
});
