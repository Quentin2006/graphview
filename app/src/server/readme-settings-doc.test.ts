import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { BUILTIN_PROVIDER_IDS } from "../shared/settings.ts";

const repoRoot = new URL("../../../", import.meta.url);
const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
const quickstart = readFileSync(fileURLToPath(new URL("../../../docs/quickstart.md", import.meta.url)), "utf8");
const engine = readFileSync(fileURLToPath(new URL("./engine/settings.ts", import.meta.url)), "utf8");
const sharedSettings = readFileSync(fileURLToPath(new URL("../shared/settings.ts", import.meta.url)), "utf8");
const dialog = readFileSync(fileURLToPath(new URL("../client/SettingsDialog.tsx", import.meta.url)), "utf8");

// Q-69: the bootstrap example named scripts/screenshot.ts, which does not exist
// at the repo root (the helper is app/scripts/screenshot.ts).
describe("bootstrap example goal paths (Q-69)", () => {
  for (const [name, doc] of [["README", readme], ["quickstart", quickstart]] as const) {
    it(`${name} names a script that exists from the repo root`, () => {
      const script = doc.match(/Add a `--dry-run` flag to\s+(\S+)\s+and write a test/)?.[1];
      expect(script).toBeTruthy();
      expect(existsSync(new URL(script!, repoRoot)), script).toBe(true);
    });
  }
});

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

  it("lists every built-in provider in the sign-in instructions", () => {
    for (const id of BUILTIN_PROVIDER_IDS) expect(readme, id).toContain(`\`${id}\``);
    const signIn = readme.split("\n").find((line) => line.includes("sign in under")) ?? "";
    expect(signIn).toContain("GitHub Copilot");
  });
});

describe("README Settings tab names", () => {
  const labels = [...dialog.matchAll(/id: "\w+"(?: as Tab)?, label: "([^"]+)"/g)].map((m) => m[1]!);
  // Every "Settings → <tab>" (or "->") reference, up to the next arrow or punctuation.
  const tabRefs = [...readme.matchAll(/Settings\s*(?:->|→)\s*([^\n→]+?)(?:\s*(?:→|->)|\s*[.,();:]|\n|$)/g)].map((m) => m[1]!.trim());

  it("only points at tabs the Settings dialog shows", () => {
    expect(labels).toEqual(expect.arrayContaining(["Models", "Run limits", "Runtime & Git", "Skills", "Automations", "Appearance"]));
    expect(tabRefs.length).toBeGreaterThan(0);
    for (const ref of tabRefs) expect(labels.some((label) => ref.startsWith(label)), `Settings → ${ref}`).toBe(true);
  });

  it("lists every tab in the Settings overview", () => {
    const overview = readme.split("\n").find((line) => line.includes("**Settings** covers")) ?? "";
    expect(overview).not.toBe("");
    for (const label of labels) expect(overview, label).toContain(label);
  });
});
