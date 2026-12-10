import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-10: docs/container-isolation.md must describe the lane/graph-PR model in the code,
// not the removed per-node PR + reviewer-rounds model.
const doc = readFileSync(new URL("../../../docs/container-isolation.md", import.meta.url), "utf8");
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("container-isolation spec vs the code", () => {
  it("does not describe the removed per-node PR/review types and settings", () => {
    expect(doc).not.toMatch(/\b(NodePrRecord|ReviewRound|reviewRounds|reviewModel|reviewRequested|postReview)\b/);
    expect(doc).not.toMatch(/review\?: boolean/);
    expect(doc).not.toContain("gh pr review");
    expect(doc).not.toMatch(/Per-node commit \+ PR/);
  });

  it("describes the current model: lane branches, one graph PR, host-gate submit_review", () => {
    expect(doc).toContain("no per-node PR");
    expect(doc).toContain("GraphPrInfo");
    expect(doc).toContain("gv/<graph>/l/<lane>");
    expect(doc).toContain("host-gate");
    expect(doc).toContain("GraphNode` has no `review` field");
  });

  it("matches the shared sources it cites", () => {
    const runstate = read("../shared/runstate.ts");
    const types = read("../shared/types.ts");
    const settings = read("../shared/settings.ts");
    // The removed model really is gone from the code the doc must match.
    for (const src of [runstate, types, settings])
      expect(src).not.toMatch(/\b(NodePrRecord|ReviewRound|reviewRounds|reviewModel|reviewRequested)\b/);
    expect(types).not.toMatch(/\breview\?:/);
    expect(runstate).toContain("GraphPrInfo");
    expect(settings).toContain("hostReview");
  });
});
