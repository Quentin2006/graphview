import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-48: docs/node-kinds.md must describe what the engine does: in-progress runs read the
// current global Run settings for maxAttempts and parallelCap, not values stored in the run doc.
const doc = readFileSync(new URL("../../../docs/node-kinds.md", import.meta.url), "utf8");
const run = readFileSync(new URL("./engine/run.ts", import.meta.url), "utf8");

describe("node-kinds legacy limits vs the engine", () => {
  it("says in-progress runs read the current global settings", () => {
    expect(doc).not.toContain("In-progress graphs honor stored values from run doc");
    expect(doc).toMatch(/In-progress graphs read the current global Run settings/);
    expect(doc).toMatch(/maxAttempts/);
    expect(doc).toMatch(/parallelCap/);
  });

  it("matches the engine, which reads runSettings() for both limits", () => {
    expect(run).toContain("r.maxAttempts = runSettings().maxAttempts");
    expect(run).toContain("const cap = runSettings().parallelCap");
  });
});
