import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-37: the Podman job runs Vitest, which never writes Playwright's
// app/test-results/, so its failure artifact was always empty. It must
// tee the Vitest output to a log file and upload that log instead.
const workflow = readFileSync(new URL("../../.github/workflows/nightly.yml", import.meta.url), "utf8");
const jobStart = workflow.indexOf("\n  rootless-podman:");
const job = jobStart === -1 ? "" : workflow.slice(jobStart);

describe("nightly.yml rootless-podman failure diagnostics (Q-37)", () => {
  it("tees the Vitest run to a log file without masking its exit code", () => {
    expect(job).toContain("set -o pipefail");
    expect(job).toMatch(
      /GV_PODMAN_TESTS=1 npx vitest run src\/server\/engine\/podman\.test\.ts 2>&1 \| tee ([\w.-]+\.log)/,
    );
  });

  it("uploads that log, not the Playwright-only test-results directory", () => {
    const log = job.match(/\| tee ([\w.-]+\.log)/)?.[1];
    expect(log).toBeDefined();
    expect(job).toContain(`path: app/${log}`);
    expect(job).not.toContain("app/test-results");
  });
});
