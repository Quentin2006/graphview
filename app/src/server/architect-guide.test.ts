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

  it("only enters spec-first planning when the graph opts in", () => {
    expect(architectPrompt("guide-test", [], [], [], [], false)).not.toContain("Spec-first mode is enabled");
    const prompt = architectPrompt("guide-test", [], [], [], [], true);
    expect(prompt).toContain("Spec-first mode is enabled");
    expect(prompt).toContain("call propose_spec");
    expect(prompt).toContain("Read .graph/guide-test/spec.json");
    expect(prompt).toContain("taskIds containing its task ID");
  });
});
