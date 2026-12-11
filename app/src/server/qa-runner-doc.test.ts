import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-5: docs/qa-runner.md claimed `all` runs a separately reported visual @visual
// pass and that @visual specs were opted into the visual suite, but qa-run.sh
// runs one unfiltered Chromium pass in `all` mode and the @visual grep only for
// MODE=visual.
const doc = readFileSync(new URL("../../../docs/qa-runner.md", import.meta.url), "utf8");
const script = readFileSync(new URL("../../scripts/qa-run.sh", import.meta.url), "utf8");

describe("qa-runner docs vs qa-run.sh", () => {
  it("does not claim all mode runs a separately reported visual pass", () => {
    expect(doc).not.toMatch(/separately reported visual/i);
  });

  it("does not claim @visual specs are only opted into the visual suite", () => {
    expect(doc).not.toMatch(/opted into the visual suite/i);
  });

  it("matches the runner: all mode runs one Chromium pass, visual is a separate selector", () => {
    // The visual grep is gated on MODE=visual; all mode falls through to the
    // unfiltered Chromium invocation.
    expect(script).toContain('if [[ "$MODE" == visual ]]; then');
    expect(script).toContain('run chromium "$OUT/playwright.json"');
    expect(script).toContain('run visual "$OUT/playwright-visual.json"');
    expect(doc).toContain("includes the `@visual` specs");
    expect(doc).toContain("`visual` selector");
  });
});
