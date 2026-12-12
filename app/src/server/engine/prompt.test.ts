import { describe, expect, it } from "vitest";
import { architectPrompt } from "./prompt.ts";

describe("architectPrompt project checks", () => {
  it("includes detected checks only when suggestions are supplied", () => {
    const withoutChecks = architectPrompt("demo");
    expect(withoutChecks).not.toContain("# Detected project checks");

    const withChecks = architectPrompt("demo", [], [], [], [], ["npm run test", "pytest"]);
    expect(withChecks).toContain("# Detected project checks");
    expect(withChecks).toContain("- `npm run test`");
    expect(withChecks).toContain("- `pytest`");
  });
});
