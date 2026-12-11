import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { RUN_NUMBER_SPECS } from "../shared/settings.ts";

// Q-43: plan.md is marked "implemented" but still described the removed command node kind,
// per-kind maxAttempts defaults and milestone commits.
const plan = readFileSync(new URL("../../../docs/plan.md", import.meta.url), "utf8");
const nodeKinds = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");

describe("docs/plan.md matches the current node-kind model", () => {
  it("does not describe removed command nodes", () => {
    expect(plan).not.toMatch(/command nodes?/i);
    expect(plan).not.toContain("`command`");
    expect(plan).not.toContain("four node kinds");
  });

  it("does not give maxAttempts per-kind defaults", () => {
    expect(plan).not.toMatch(/defaults to 5/);
    expect(plan).not.toMatch(/1 for command/);
    expect(plan).not.toMatch(/5 for agent\/join/);
  });

  it("does not claim milestones commit or have a commit tool", () => {
    expect(plan).not.toMatch(/milestone commits/i);
    expect(plan).not.toContain("`commit`");
  });

  it("states the global maxAttempts default that the Run settings define", () => {
    expect(RUN_NUMBER_SPECS.maxAttempts.default).toBe(10);
    expect(plan).toMatch(/maxAttempts.*default 10/);
  });

  it("mentions every node kind, subgraph included", () => {
    for (const kind of ["`agent`", "`condition`", "`join`", "`milestone`", "`subgraph`"]) expect(plan).toContain(kind);
    // node-kinds.md's kind row is the one place all five are listed.
    const row = nodeKinds.split("\n").find((l) => l.startsWith("| `kind` |"));
    for (const kind of ["agent", "condition", "join", "milestone", "subgraph"]) expect(row).toContain(`"${kind}"`);
  });

  it("says milestones are not auto-retried rather than exempt from maxAttempts", () => {
    expect(plan).not.toMatch(/milestones never accept it/);
    expect(plan).toMatch(/milestones count against it but are not auto-retried/);
  });

  it("names the gv refs, not only the graph branch, as where the app writes", () => {
    expect(plan).not.toMatch(/graph branch and the PR .* are the only places the app writes/);
    expect(plan).toMatch(/writes only under its own `gv\/<graph>\/` refs/);
    expect(plan).toMatch(/never touches the user's branches/);
  });

  it("describes conditions and the milestone PR", () => {
    expect(plan).toContain("`condition`");
    expect(plan).toMatch(/milestone.*graph PR/i);
  });
});
