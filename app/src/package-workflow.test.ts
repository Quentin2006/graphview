import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-35: packaging verification must run on pull requests, not only after merge to main.
const workflow = readFileSync(new URL("../../.github/workflows/package.yml", import.meta.url), "utf8");
const docs = readFileSync(new URL("../../docs/package-validation.md", import.meta.url), "utf8");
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

// Q-38: CI, the documented local check and the packaged README each pointed
// PROJECT_DIR somewhere else (RUNNER_TEMP, the stage root, and the package dir),
// so the "same check" was not the same and package users wrote project data into
// the install directory. All of them now use a dedicated project directory.
describe("package PROJECT_DIR convention (Q-38)", () => {
  it("uses a dedicated project dir for CI verification", () => {
    expect(workflow).toMatch(/project="\$stage\/project"/);
    expect(workflow).toMatch(/PROJECT_DIR="\$project"/);
  });

  it("uses the same convention in the documented local check", () => {
    expect(docs).toMatch(/project="\$stage\/project"/);
    expect(docs).toMatch(/PROJECT_DIR="\$project"/);
  });

  it("never makes the stage root, runner temp or package dir the project", () => {
    expect(workflow).not.toMatch(/PROJECT_DIR="\$RUNNER_TEMP"/);
    expect(workflow).not.toMatch(/PROJECT_DIR="\$PWD"/);
    expect(docs).not.toMatch(/PROJECT_DIR="\$stage"/);
    expect(docs).not.toMatch(/PROJECT_DIR="\$PWD"/);
  });

  it("keeps the packaged quick-start project outside the package directory", () => {
    expect(workflow).toContain('PROJECT_DIR=~/graphview-project npm start');
    expect(docs).toContain('PROJECT_DIR="$HOME/graphview-project" npm start');
  });
});
