import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// A4: the preflight sheet is user-visible, so the docs must describe it and its override rule.
const readme = readFileSync(new URL("../../../README.md", import.meta.url), "utf8");
const troubleshooting = readFileSync(new URL("../../../docs/troubleshooting.md", import.meta.url), "utf8");

describe("preflight docs", () => {
  it("README describes the sheet and what it checks", () => {
    expect(readme).toContain("preflight sheet");
    for (const phrase of ["merge/rebase in progress", "container runtime", "mount paths", "token budget"]) {
      expect(readme).toContain(phrase);
    }
    expect(readme).toContain("Start anyway");
  });

  it("troubleshooting explains fail vs warn and the force override", () => {
    expect(troubleshooting).toContain("GET /api/graphs/:name/run/preflight");
    expect(troubleshooting).toContain("{force: true}");
  });

  it("docs scope the gate: resume ignores warnings, automations are not gated", () => {
    for (const doc of [readme, troubleshooting]) {
      expect(doc).toContain("automations are not preflight-gated");
      expect(doc).toContain("not gated on warnings");
    }
  });
});
