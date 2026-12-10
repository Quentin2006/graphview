import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const doc = fileURLToPath(new URL("../../../docs/tailnet-access.md", import.meta.url));

describe("tailnet access docs", () => {
  it("uses only example identities, never a real login", () => {
    const emails = readFileSync(doc, "utf8").match(/[\w.+-]+@[\w.-]+/g) ?? [];
    expect(emails.length).toBeGreaterThan(0);
    for (const email of emails) expect(email).toMatch(/@example\.(com|invalid)$/);
  });
});
