import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
const engine = readFileSync(fileURLToPath(new URL("./engine/settings.ts", import.meta.url)), "utf8");
const sharedSettings = readFileSync(fileURLToPath(new URL("../shared/settings.ts", import.meta.url)), "utf8");

describe("README settings.json field list", () => {
  it("names every field of the Settings interface", () => {
    const body = engine.match(/export interface Settings \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const fields = [...body.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]!);
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(readme, field).toContain(`\`${field}\``);
  });

  it("documents the global Max attempts per node Run limit (Q-65)", () => {
    const def = sharedSettings.match(/maxAttempts:\s*\{\s*default:\s*(\d+)[^}]*label:\s*"([^"]+)"/);
    expect(def, "maxAttempts default/label in shared settings").not.toBeNull();
    expect(readme).not.toContain("There is no per-node `maxAttempts` budget");
    expect(readme).toContain(`"${def![2]}"`);
    expect(readme).toContain(`default ${def![1]}`);
  });
});
