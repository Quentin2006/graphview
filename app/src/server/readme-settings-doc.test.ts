import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const readme = readFileSync(fileURLToPath(new URL("../../../README.md", import.meta.url)), "utf8");
const engine = readFileSync(fileURLToPath(new URL("./engine/settings.ts", import.meta.url)), "utf8");
const dialog = readFileSync(fileURLToPath(new URL("../client/SettingsDialog.tsx", import.meta.url)), "utf8");

describe("README settings.json field list", () => {
  it("names every field of the Settings interface", () => {
    const body = engine.match(/export interface Settings \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const fields = [...body.matchAll(/^\s+(\w+)\??:/gm)].map((m) => m[1]!);
    expect(fields.length).toBeGreaterThan(0);
    for (const field of fields) expect(readme, field).toContain(`\`${field}\``);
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
