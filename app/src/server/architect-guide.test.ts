// The built-in Architect guide: parseable, architect-only, and every embedded example valid.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSkillMd } from "../shared/skills.ts";
import { validateGraph } from "../shared/validate.ts";
import { architectPrompt } from "./engine/prompt.ts";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const skillText = read("../../skills/graphview-architect/SKILL.md");
const nodeKindsText = read("../../../docs/node-kinds.md");

describe("built-in graphview-architect skill", () => {
  const parsed = parseSkillMd(skillText);

  it("parses as an architect-only, non-default skill", () => {
    expect(parsed.errors).toEqual([]);
    expect(parsed.input.name).toBe("graphview-architect");
    expect(parsed.input.architect).toBe(true);
    expect(parsed.input.default).toBe(false);
    expect(parsed.input.content.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(skillText)).toBeLessThan(64 * 1024);
  });

  it("mentions every node kind and the core concepts", () => {
    for (const word of ["agent", "command", "condition", "join", "milestone", "fork", "route", "isolation", "mounts", "review"]) {
      expect(skillText.toLowerCase()).toContain(word);
    }
  });

  it("is included in full in the assembled Architect prompt", () => {
    const prompt = architectPrompt("guide-test", [], [], [{ name: parsed.input.name, description: parsed.input.description, content: parsed.input.content }]);
    expect(prompt).toContain(parsed.input.content.trim());
    expect(prompt).toContain("The graphview-architect skill below is the reference");
  });

  it("explains when to use the unrestricted host shell", () => {
    const prompt = architectPrompt("guide-test");
    expect(prompt).toContain("run_command (full permissions, streamed stdout and stderr, default timeout 600 seconds)");
    expect(prompt).toContain("Prefer read-only commands unless the user asks for an action, and never write project code yourself.");
  });

  it("explains how approved milestones update a checked-out base", () => {
    const prompt = architectPrompt("guide-test");
    expect(prompt).toContain("updates the checkout if it is on the base branch");
    expect(prompt).toContain("keeps the named stash and reports it");
    expect(prompt).not.toContain("the user's checkout is never touched");
  });
});

describe("example graphs", () => {
  function graphsIn(text: string, source: string): Array<{ graph: unknown; source: string }> {
    const out: Array<{ graph: unknown; source: string }> = [];
    for (const m of text.matchAll(/```json\s*\n([\s\S]*?)```/g)) {
      let value: unknown;
      try { value = JSON.parse(m[1]!); } catch (e) {
        throw new Error(`${source}: invalid JSON graph block: ${(e as Error).message}`);
      }
      if (value && typeof value === "object" && "nodes" in value) out.push({ graph: value, source });
    }
    return out;
  }

  it.each([
    ...graphsIn(skillText, "app/skills/graphview-architect/SKILL.md"),
    ...graphsIn(nodeKindsText, "docs/node-kinds.md"),
  ])("validates the graph block from $source", ({ graph, source }) => {
    const result = validateGraph(graph);
    expect(result.ok, `${source}: ${result.ok ? "" : result.errors.join("; ")}`).toBe(true);
  });
});
