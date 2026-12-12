// The packaged runtime must not inherit app/.npmrc: its include=dev overrides
// npm ci --omit=dev and pulls the whole dev toolchain into the package.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), "utf8");
const copyLines = (text: string) => text.split("\n").filter((line) => /\bcp\b/.test(line)).join("\n");

describe("packaged runtime", () => {
  it("does not stage the dev-only app/.npmrc", () => {
    expect(copyLines(read("../../.github/workflows/package.yml"))).not.toContain(".npmrc");
  });

  it("does not document staging the dev-only app/.npmrc", () => {
    expect(copyLines(read("../../docs/package-validation.md"))).not.toContain(".npmrc");
  });
});
