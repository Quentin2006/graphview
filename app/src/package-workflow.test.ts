import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-35: packaging verification must run on pull requests, not only after merge to main.
const workflow = readFileSync(new URL("../../.github/workflows/package.yml", import.meta.url), "utf8");
const onBlock = workflow.match(/^on:\n([\s\S]*?)^permissions:/m)?.[1] ?? "";

describe("package.yml triggers", () => {
  it("runs on pull requests so packaging regressions are caught pre-merge", () => {
    expect(onBlock).toMatch(/^ {2}pull_request:/m);
  });

  it("still runs on pushes to main and manual dispatch", () => {
    expect(onBlock).toMatch(/^ {2}push:\n {4}branches: \[main\]/m);
    expect(onBlock).toMatch(/^ {2}workflow_dispatch:/m);
  });
});
