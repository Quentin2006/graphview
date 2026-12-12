import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// Q-60: docs/skills.md cited a built-in skill that does not exist and still
// described removed command nodes and the graph parallel cap.
const doc = readFileSync(new URL("../../../docs/skills.md", import.meta.url), "utf8");
const validate = readFileSync(new URL("../shared/validate.ts", import.meta.url), "utf8");

describe("docs/skills.md matches the current skill model", () => {
  it("cites only built-in skills that ship with the app", () => {
    const cited = [...doc.matchAll(/app\/skills\/([a-z0-9-]+)\/SKILL\.md/g)].map((m) => m[1]);
    expect(cited.length).toBeGreaterThan(0);
    for (const name of cited)
      expect(existsSync(fileURLToPath(new URL(`../../skills/${name}/SKILL.md`, import.meta.url))), name).toBe(true);
  });

  it("does not describe removed command nodes or the parallel cap", () => {
    expect(doc).not.toMatch(/command (or milestone )?nodes?/i);
    expect(doc).not.toMatch(/parallel ?cap/i);
    expect(validate).toContain("parallelCap was removed");
  });

  it("states that skills are only allowed on agent and join nodes", () => {
    expect(doc).toContain("skills are only allowed on agent and join nodes");
    expect(validate).toContain("skills are only allowed on agent and join nodes");
  });
});
