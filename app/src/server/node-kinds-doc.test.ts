import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-50: docs/node-kinds.md listed `isolation`/`mounts` as ordinary base fields
// without the per-kind limits or the NodeMount contract enforced in validate.ts.
const doc = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");
const validate = readFileSync(new URL("../shared/validate.ts", import.meta.url), "utf8");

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
