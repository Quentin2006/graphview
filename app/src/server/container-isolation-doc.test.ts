import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-10: docs/container-isolation.md must describe the lane/graph-PR model in the code,
// not the removed per-node PR + reviewer-rounds model.
// Q-11: it must not describe command nodes, `isolation`/`mounts` on command nodes, or
// milestone `approve`/`scope` options — the validator rejects/removes all of those.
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

  it("says the file-ownership integration case is automated, as podman.test.ts does", () => {
    const podman = read("./engine/podman.test.ts");
    // The gated integration test really does assert host ownership of a file created in the mount.
    expect(podman).toContain("created-inside");
    expect(podman).toMatch(/expect\(st\.uid\)\.toBe\(uid\)/);
    expect(doc).not.toMatch(/file[-\s]ownership[^.]*not\s+automated/i);
    expect(doc).toMatch(/file[-\s]ownership[^.]*automated/i);
    // Finish/Reopen remains the manual case.
    expect(doc).toMatch(/Finish\/Reopen[^.]*not\s+automated/i);
  });

  it("does not describe host ports as remembered (Q-70)", () => {
    const readme = read("../../../README.md");
    const troubleshooting = read("../../../docs/troubleshooting.md");
    // Host ports are assigned by the kernel and re-read from `podman port` on every inspection.
    for (const text of [readme, doc, troubleshooting])
      expect(text).not.toMatch(/remembered host port|remembered number/i);
    expect(readme).toContain("published host port is in use");
    expect(troubleshooting).toContain("in-use host port");
  });

  it("does not document command nodes or fields the validator rejects", () => {
    expect(doc).not.toMatch(/agent, command and join/);
    expect(doc).not.toMatch(/agent\/command\/join/);
    expect(doc).not.toMatch(/command-node command/);
    expect(doc).not.toMatch(/`commandTask`,/);
    // The current per-kind field limits, as in validate.ts.
    expect(doc).toContain("`isolation: \"host\"` (agent nodes only)");
    expect(doc).toContain("(agent only, default");
    expect(doc).toContain("(agent and join; max 10)");
    expect(doc).not.toMatch(/isolation: "host"` \(agent and command/);
    // Milestones have no options; approve/scope may only appear as removed/legacy fields.
    expect(doc).toContain("A milestone has no options");
    expect(doc).not.toMatch(/milestone\.(approve|scope)/);
    expect(doc).not.toMatch(/approve` defaults/);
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

  it("matches the GitHub API signatures it documents", () => {
    const github = read("./engine/github.ts");
    const pushBranchArgs = (src: string) => {
      const match = src.match(/pushBranch\(args: \{([\s\S]*?)\}\)/);
      if (!match) throw new Error("pushBranch args not found");
      return match[1];
    };
    const documented = pushBranchArgs(doc);
    // Every parameter the code takes, with its optionality and type, is in the doc.
    for (const [, name, optional, type] of pushBranchArgs(github).matchAll(/(\w+)(\?)?: (\w+)/g))
      expect(documented).toContain(`${name}${optional ?? ""}: ${type}`);
  });

  it("matches the gitflow and host-gate APIs it names", () => {
    const gitflow = read("./engine/gitflow.ts");
    const run = read("./engine/run.ts");
    // Removed gitflow APIs must not come back into the code or the doc.
    for (const gone of ["createLaneClone", "createForkBranch", "mergeForkBranches"]) {
      expect(gitflow).not.toContain(`function ${gone}`);
      expect(doc).not.toContain(gone);
    }
    // Every gitflow function the doc names exists in gitflow.ts.
    for (const name of ["attachLaneClone", "mergeInLane", "mergeIntoTarget", "deleteGraphBranches"]) {
      expect(doc).toContain(name);
      expect(gitflow).toContain(`function ${name}`);
    }
    // A deny is final; only a missing verdict falls through to the user gate, and checks
    // (including milestone checks) take the same gate.
    expect(run).toMatch(/decision === "deny"\)\s*\{\s*return/);
    expect(doc).not.toMatch(/deny \(or no verdict\)/i);
    expect(doc).toMatch(/milestone checks/i);
    expect(doc).toMatch(/deny[^.]*\bis final\b/i);
  });
});
