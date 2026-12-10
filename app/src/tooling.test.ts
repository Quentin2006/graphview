import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Guards the e2e typecheck project: without it, type errors in app/e2e never fail CI.
describe("typecheck", () => {
  it("includes the Playwright e2e suite", () => {
    const e2e = JSON.parse(readFileSync("tsconfig.e2e.json", "utf8")) as { include: string[] };
    expect(e2e.include).toContain("e2e");
    const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { scripts: Record<string, string> };
    expect(pkg.scripts.typecheck).toContain("tsconfig.e2e.json");
  });
});
