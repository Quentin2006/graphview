import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const notes = readFileSync(fileURLToPath(new URL("../../../docs/ui-overhaul-notes.md", import.meta.url)), "utf8");
const theme = readFileSync(fileURLToPath(new URL("../client/theme.ts", import.meta.url)), "utf8");

describe("ui-overhaul notes follow-ups", () => {
  it("does not list a light theme as unimplemented when one is shipped", () => {
    expect(theme).toContain('"light"');
    const followUps = notes.split("## Suggested follow-ups")[1] ?? "";
    expect(followUps).not.toMatch(/light theme/i);
  });
});
