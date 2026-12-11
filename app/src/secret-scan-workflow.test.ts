import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Scanning all history on every PR meant a fake secret on any unrelated branch
// failed every open PR. PRs now scan only base..head; main still scans everything.
const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");

function secretScanJobLines(): string[] {
  const lines = workflow.split("\n");
  const start = lines.findIndex((line) => /^ {2}secret-scan:$/.test(line));
  expect(start).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((line, index) => index > start && /^ {2}\S/.test(line));
  return lines.slice(start, end === -1 ? undefined : end);
}

function steps(lines: string[]): string[][] {
  const result: string[][] = [];
  for (const line of lines) {
    if (/^\s*-\s/.test(line)) result.push([line]);
    else result.at(-1)?.push(line);
  }
  return result;
}

function stepNamed(name: string): string {
  const step = steps(secretScanJobLines()).find((entry) =>
    entry.some((line) => line.includes(`name: ${name}`)),
  );
  expect(step).toBeDefined();
  return step!.join("\n");
}

describe("CI secret scan", () => {
  it("keeps the job name and the pinned, checksum-verified gitleaks install", () => {
    expect(secretScanJobLines()[0]).toBe("  secret-scan:");
    expect(workflow).toContain("name: Secret scan (gitleaks)");
    const install = stepNamed("Install gitleaks (pinned version, checksum-verified)");
    expect(install).toContain('version="8.30.1"');
    expect(install).toMatch(/expected_sha256="[0-9a-f]{64}"/);
    expect(install).toContain("sha256sum -c -");
  });

  it("checks out full history so the PR base commit is available", () => {
    const checkout = stepNamed("Checkout");
    expect(checkout).toContain("fetch-depth: 0");
  });

  it("scans only the PR commit range on pull requests", () => {
    const prScan = stepNamed("Scan for secrets (pull request range)");
    expect(prScan).toContain("if: github.event_name == 'pull_request'");
    expect(prScan).toContain(
      '--log-opts="${{ github.event.pull_request.base.sha }}..HEAD"',
    );
    expect(prScan).toContain("--config .gitleaks.toml");
  });

  it("scopes push scans to the pushed range and scans everything on manual runs", () => {
    const fullScan = stepNamed("Scan for secrets (full history)");
    expect(fullScan).toContain("if: github.event_name != 'pull_request'");
    // Pushes scan before..SHA; a brand-new branch (all-zero before) scans everything.
    expect(fullScan).toContain('if [[ "${before}" =~ ^0+$ ]]');
    expect(fullScan).toContain('--log-opts="${before}..${GITHUB_SHA}"');
    // Manual runs get no --log-opts: gitleaks detect walks the whole history.
    expect(fullScan).toMatch(/else\n\s+"\$\{RUNNER_TEMP\}\/gitleaks" "\$\{args\[@\]\}"\n\s+fi/);
    expect(fullScan).toContain("--config .gitleaks.toml");
  });
});
