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

// Q-137: without a job timeout a hung package server holds the runner until
// GitHub's 360-minute default, and without --max-time the readiness curl itself
// never returns on a listening-but-silent server, so the retry loop cannot bound it.
describe("package.yml timeouts (Q-137)", () => {
  it("sets a job timeout-minutes", () => {
    expect(workflow).toMatch(/^ {4}timeout-minutes: \d+$/m);
  });

  it("bounds each readiness curl with --max-time", () => {
    expect(workflow).toMatch(/curl --fail --silent --max-time \d+ /);
  });
});
