import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// Q-114: the checksum was taken from the absolute runner path, so the published
// .sha256 recorded a path that does not exist after download and
// `sha256sum -c` failed with "No such file or directory".
describe("package.yml checksum (Q-114)", () => {
  it("records a bare filename, not an absolute path", () => {
    const line = workflow.match(/.*sha256sum.*graphview\.tar\.gz\.sha256.*/)?.[0] ?? "";
    expect(line).toContain("(cd \"$RUNNER_TEMP\" && sha256sum graphview.tar.gz > graphview.tar.gz.sha256)");
  });

  it("verifies after the tarball is moved away from where it was hashed", () => {
    const source = mkdtempSync(join(tmpdir(), "graphview-sha-src-"));
    const download = mkdtempSync(join(tmpdir(), "graphview-sha-dl-"));
    try {
      writeFileSync(join(source, "graphview.tar.gz"), "package bytes");
      // Same command the workflow runs.
      execFileSync("bash", ["-c", "sha256sum graphview.tar.gz > graphview.tar.gz.sha256"], { cwd: source });
      for (const file of ["graphview.tar.gz", "graphview.tar.gz.sha256"]) {
        copyFileSync(join(source, file), join(download, file));
      }
      rmSync(source, { recursive: true, force: true });
      const output = execFileSync("sha256sum", ["--check", "graphview.tar.gz.sha256"], { cwd: download, encoding: "utf8" });
      expect(output).toContain("graphview.tar.gz: OK");
    } finally {
      rmSync(source, { recursive: true, force: true });
      rmSync(download, { recursive: true, force: true });
    }
  });
});
