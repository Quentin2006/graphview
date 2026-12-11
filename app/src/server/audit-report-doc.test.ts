import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-63: docs/audit-report.md summarizes and quotes the live smoke report, so that evidence
// must stay inspectable in the repository instead of only in git history.
const audit = readFileSync(new URL("../../../docs/audit-report.md", import.meta.url), "utf8");
const smokeUrl = new URL("../../../smoke/REPORT.md", import.meta.url);

describe("audit report's smoke evidence", () => {
  it("keeps the smoke report it quotes in the repository", () => {
    expect(existsSync(smokeUrl)).toBe(true);
    const smoke = readFileSync(smokeUrl, "utf8");
    expect(smoke.trimEnd().split("\n").at(-1)).toBe("SMOKE: PASS");
    expect(audit).toContain("`smoke/REPORT.md`");
    expect(audit).toContain("`SMOKE: PASS`");
  });
});
