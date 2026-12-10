import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// actions/checkout persists GITHUB_TOKEN in .git/config unless told not to, and
// these workflows run `npm ci` (and its dependency lifecycle scripts) afterwards.
describe.each(["ci.yml", "package.yml"])("%s checkout hardening", (workflow) => {
  it("never persists the GitHub token", () => {
    const lines = readFileSync(new URL(`../../.github/workflows/${workflow}`, import.meta.url), "utf8").split("\n");
    const steps: string[][] = [];
    for (const line of lines) {
      if (/^\s*-\s/.test(line)) steps.push([line]);
      else steps.at(-1)?.push(line);
    }
    const checkouts = steps.filter((step) => step.some((line) => line.includes("actions/checkout@")));
    expect(checkouts.length).toBeGreaterThan(0);
    for (const step of checkouts) expect(step.join("\n")).toContain("persist-credentials: false");
  });
});
