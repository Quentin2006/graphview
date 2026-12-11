import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-47: docs/node-kinds.md lane integration must say merge, not rebase —
// prepareNodeLane merges each uncontained parent head via mergeInLane
// (git merge, conflicts left as pending MERGE_HEAD for the node's conversation).
const doc = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");
const gitflow = readFileSync(new URL("./engine/gitflow.ts", import.meta.url), "utf8");

describe("node-kinds lane model vs the engine", () => {
  it("says sequential nodes merge the previous head, not rebase onto it", () => {
    expect(doc).not.toMatch(/rebases onto the previous node/);
    expect(doc).toContain("merges the previous node's latest commit into the lane");
    expect(doc).toMatch(/MERGE_HEAD[^.]*own conversation to resolve/);
  });

  it("matches mergeInLane, which merges and never rebases", () => {
    const fn = gitflow.slice(gitflow.indexOf("export async function mergeInLane"), gitflow.indexOf("/** Advance a branch"));
    expect(fn).toContain('["merge", "--no-edit", "--no-overwrite-ignore", "FETCH_HEAD"]');
    expect(fn).not.toContain('"rebase"');
  });
});
