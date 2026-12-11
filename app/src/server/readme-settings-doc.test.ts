import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDER_IDS } from "../shared/settings.ts";

const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
const engine = readFileSync(fileURLToPath(new URL("./engine/settings.ts", import.meta.url)), "utf8");

describe("README settings.json field list", () => {
  it("names every field of the Settings interface", () => {
    const body = engine.match(/export interface Settings \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const fields = [...body.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]!);
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(readme, field).toContain(`\`${field}\``);
  });

  it("lists every built-in provider in the sign-in instructions", () => {
    for (const id of BUILTIN_PROVIDER_IDS) expect(readme, id).toContain(`\`${id}\``);
    const signIn = readme.split("\n").find((line) => line.includes("Settings -> Accounts")) ?? "";
    expect(signIn).toContain("GitHub Copilot");
  });
});
