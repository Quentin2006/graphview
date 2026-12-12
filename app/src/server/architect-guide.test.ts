// The built-in Architect guide and system prompt should teach the current graph model.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseSkillMd } from "../shared/skills.ts";
import { architectPrompt } from "./engine/prompt.ts";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");

const skillText = read("../../skills/graphview-architect/SKILL.md");

describe("built-in graphview-architect skill", () => {
  const parsed = parseSkillMd(skillText);

  it("parses as an architect-only, non-default skill", () => {
    expect(parsed.errors).toEqual([]);
    expect(parsed.input.name).toBe("graphview-architect");
    expect(parsed.input.architect).toBe(true);
    expect(parsed.input.default).toBe(false);
    expect(parsed.input.content.length).toBeGreaterThan(0);
    expect(skillText.trimEnd().split("\n").length).toBeLessThan(75);
  });

  it("teaches the same current model as the Architect prompt", () => {
    for (const text of [skillText, architectPrompt("guide-test")]) {
      expect(text).toContain("submit_route(route, reason)");
      expect(text).toMatch(/condition.{0,30}route.{0,40}ancestor/i);
      expect(text).toMatch(/never (loop )?across a fork\/join boundary/i);
      expect(text).toContain("read-only review agent");
      expect(text).toContain("output.check");
      for (const removed of ["command node", "reviewer", "maxAttempts", "parallelCap", "timeoutSec", "milestone.approve"]) {
        expect(text).not.toContain(removed);
      }
    }
  });

  it("is listed by name in the assembled Architect prompt and loads in full with load_skill", () => {
    const prompt = architectPrompt("guide-test", [], [], [{ name: parsed.input.name, description: parsed.input.description }]);
    expect(prompt).toContain(`- ${parsed.input.name} — ${parsed.input.description}`);
    expect(prompt).not.toContain(parsed.input.content.trim());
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
