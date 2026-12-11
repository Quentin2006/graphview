import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-43: plan.md is marked "implemented" but still described the removed command node kind,
// per-kind maxAttempts defaults and milestone commits.
const plan = readFileSync(new URL("../../../docs/plan.md", import.meta.url), "utf8");
const settings = readFileSync(new URL("../shared/settings.ts", import.meta.url), "utf8");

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
    expect(settings).toContain("maxAttempts: { default: 10");
    expect(plan).toMatch(/maxAttempts.*default 10/);
  });

  it("describes conditions and the milestone PR", () => {
    expect(plan).toContain("`condition`");
    expect(plan).toMatch(/milestone.*graph PR/i);
  });
});
