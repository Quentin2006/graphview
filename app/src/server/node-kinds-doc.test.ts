import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultRunSettings } from "../shared/settings.ts";

// Q-42: docs/node-kinds.md must list the real Run settings, under their real names and defaults.
const doc = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");

/** The settings block of §6, parsed as JSON. */
function settingsBlock(): Record<string, unknown> {
  const section = doc.split(/^## 6\. Settings$/m)[1]?.split(/^## 7\./m)[0] ?? "";
  const block = section.match(/```jsonc\n([\s\S]*?)```/)?.[1];
  if (!block) throw new Error("no settings JSON block in docs/node-kinds.md");
  return JSON.parse(block) as Record<string, unknown>;
}

describe("node-kinds Run settings block", () => {
  it("lists exactly the real settings with their real defaults", () => {
    expect(settingsBlock()).toEqual(defaultRunSettings());
  });

  it("does not repeat removed or renamed setting names", () => {
    for (const stale of ["resumeDelays", "fileToolLimits", "transcriptLength", "inspectOutputLength", "uploadLimitBytes", "maxFileSize", "readBytes", "readLines"])
      expect(doc, stale).not.toMatch(new RegExp(`\\b${stale}\\b`));
  });
});

// Q-47: docs/node-kinds.md lane integration must say merge, not rebase —
// prepareNodeLane merges each uncontained parent head via mergeInLane
// (git merge, conflicts left as pending MERGE_HEAD for the node's conversation).
const doc = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");
const gitflow = readFileSync(new URL("./engine/gitflow.ts", import.meta.url), "utf8");
// Q-50: docs/node-kinds.md listed `isolation`/`mounts` as ordinary base fields
// without the per-kind limits or the NodeMount contract enforced in validate.ts.
const validate = readFileSync(new URL("../shared/validate.ts", import.meta.url), "utf8");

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

describe("node-kinds isolation/mounts schema vs validate.ts", () => {
  it("states the per-kind limits", () => {
    expect(doc).toContain("**Agent nodes only**");
    expect(doc).toContain("**Agent and join nodes only**");
    expect(doc).toContain("`isolation` is rejected on every kind except `agent`");
    expect(doc).toContain("`mounts` is rejected on every kind except `agent` and `join`");
    // The validator really enforces them.
    expect(validate).toContain('isolation is only allowed on agent nodes');
    expect(validate).toContain('mounts are only allowed on agent and join nodes');
  });

  it("documents the NodeMount contract", () => {
    expect(doc).toContain('"path": string, "mode": "ro" | "rw", "why": string');
    expect(doc).toContain("At most **10** mounts");
    expect(doc).toMatch(/`why`: required/);
    expect(doc).toContain("Duplicate `path`s are rejected");
    expect(doc).toContain("must have the same `mode` as its child");
    expect(doc).toMatch(/protected system directory \(`\/etc`/);
    expect(doc).toContain("`docs/container-isolation.md`");
  });

  it("matches the mount rules in validate.ts", () => {
    expect(validate).toContain("mounts must have at most 10 entries");
    expect(validate).toContain('mode must be "ro" or "rw"');
    expect(validate).toContain(".why must be a non-empty sentence");
    expect(validate).toContain("duplicate mount path");
    expect(validate).toContain("but they have different modes");
    for (const dir of ["/etc", "/usr", "/proc", "/etc/ssh", "/etc/ssl/private", ".ssh", ".password-store"])
      expect(doc).toContain(dir);
  });
});
