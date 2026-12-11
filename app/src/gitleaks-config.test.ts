import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const config = readFileSync(new URL("../../.gitleaks.toml", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");

function allowlistRegexes(): string[] {
  const section = config.split(/^\[allowlist\]/m)[1]?.split(/^\[/m)[0] ?? "";
  const block = /regexes\s*=\s*\[([\s\S]*?)\]/.exec(section)?.[1] ?? "";
  return [...block.matchAll(/'''([\s\S]*?)'''/g)].map((match) => match[1]);
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Fake fixture credential, never a real secret. It survives in old commits.
const FIXTURE_CREDENTIALS = ["sk-live-verysecret-123"];
// Deterministic stand-in for a real high-entropy key, built at runtime so no
// secret-looking literal is ever committed: the allowlist must not hide it.
const PLANTED_SECRET = `sk-live-${createHash("sha256")
  .update("gitleaks-config-test")
  .digest("base64url")
  .slice(0, 16)}`;

describe("gitleaks config", () => {
  it("allowlists the fake n8n fixture credentials as exact strings", () => {
    const regexes = allowlistRegexes();
    const exactValues = FIXTURE_CREDENTIALS.map(escapeRegExp);
    for (const value of FIXTURE_CREDENTIALS) {
      expect(regexes).toContain(escapeRegExp(value));
      // Nothing broader than a fixture literal may be what allowlists it.
      for (const regex of regexes.filter((entry) => new RegExp(entry).test(value))) {
        expect(exactValues).toContain(regex);
      }
    }
  });

  it("scopes push and pull request scans to their commit ranges", () => {
    expect(workflow).toContain('before}..${GITHUB_SHA}');
    expect(workflow).toContain("^0+$");
    expect(workflow).toContain("github.event.pull_request.base.sha");
    expect(workflow).toContain("github.event.pull_request.head.sha");
    expect(workflow).toContain("Secret scan (gitleaks)");
  });

  it("allowlists the fake worker test token as an exact string", () => {
    expect(allowlistRegexes()).toContain("^0123456789abcdef$");
  });

  it("still detects a planted high-entropy secret", () => {
    for (const regex of allowlistRegexes()) {
      expect(new RegExp(regex).test(PLANTED_SECRET)).toBe(false);
    }
  });
});
