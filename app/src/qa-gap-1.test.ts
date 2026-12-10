import { describe, expect, it } from "vitest";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import config from "../e2e/playwright.config.ts";

const e2eDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "e2e");
const appDir = resolve(e2eDir, "..");

describe("Playwright artifact output", () => {
  it("writes test-results where CI uploads them", () => {
    // Playwright resolves outputDir relative to the config file's directory.
    expect(resolve(e2eDir, config.outputDir ?? "")).toBe(resolve(appDir, "test-results"));
  });
});
