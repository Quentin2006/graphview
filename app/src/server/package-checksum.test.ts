import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Q-114: the published artifact ships graphview.tar.gz and its .sha256 together, and docs/package-validation.md
// tells users to run `sha256sum --check graphview.tar.gz.sha256` next to them. The checksum line must therefore
// record the bare file name, not the absolute path of the CI runner that produced it.
const workflow = readFileSync(fileURLToPath(new URL("../../../.github/workflows/package.yml", import.meta.url)), "utf8");
const checksumLine = workflow.split("\n").find((line) => line.includes("sha256sum") && line.includes(".sha256"));
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("published package checksum (Q-114)", () => {
  // Needs bash and sha256sum, so only Linux (CI) runs it.
  it.skipIf(process.platform !== "linux")("records a relative file name so sha256sum --check works after download", () => {
    expect(checksumLine).toBeDefined();
    // Run the workflow's own command with the runner temp directory in place of $RUNNER_TEMP.
    const runnerTemp = mkdtempSync(join(tmpdir(), "gv-checksum-"));
    dirs.push(runnerTemp);
    writeFileSync(join(runnerTemp, "graphview.tar.gz"), "package bytes\n");
    const run = spawnSync("bash", ["-c", `set -euo pipefail\n${checksumLine!}`], { env: { ...process.env, RUNNER_TEMP: runnerTemp } });
    expect(run.status).toBe(0);
    const recorded = readFileSync(join(runnerTemp, "graphview.tar.gz.sha256"), "utf8").trim().split(/\s+/).slice(1).join(" ");
    expect(recorded).toBe("graphview.tar.gz");

    // Simulate a user downloading both files elsewhere: verification must pass without the runner path.
    const download = mkdtempSync(join(tmpdir(), "gv-download-"));
    dirs.push(download);
    copyFileSync(join(runnerTemp, "graphview.tar.gz"), join(download, "graphview.tar.gz"));
    copyFileSync(join(runnerTemp, "graphview.tar.gz.sha256"), join(download, "graphview.tar.gz.sha256"));
    rmSync(runnerTemp, { recursive: true, force: true });
    const check = spawnSync("sha256sum", ["--check", "graphview.tar.gz.sha256"], { cwd: download, encoding: "utf8" });
    expect(check.stdout + check.stderr).toContain("OK");
    expect(check.status).toBe(0);
  });
});
