import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-5: docs/qa-runner.md claimed `all` runs a separately reported visual @visual
// pass and that @visual specs were opted into the visual suite, but qa-run.sh
// runs one unfiltered Chromium pass in `all` mode and the @visual grep only for
// MODE=visual.
const doc = readFileSync(new URL("../../../docs/qa-runner.md", import.meta.url), "utf8");
const script = readFileSync(new URL("../../scripts/qa-run.sh", import.meta.url), "utf8");
const nightly = readFileSync(new URL("../../../.github/workflows/nightly.yml", import.meta.url), "utf8");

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

  // Q-52: the chromium job has no screenshot upload, so @visual captures must not
  // run there; previously it ran them ungrepped and the visual job ran them again.
  it("excludes @visual from the chromium selector so captures run once, in the visual suite", () => {
    expect(script).toContain('[[ "$MODE" == chromium ]] && chromium_grep=(--grep-invert @visual)');
    expect(doc).not.toMatch(/run in both the Chromium pass and the `visual` suite/i);
  });

  // Nightly has no separate visual job, so filtering @visual out of its repeated
  // Chromium run would drop those specs from nightly flake coverage entirely.
  it("keeps @visual specs in the nightly repeated Chromium run", () => {
    expect(nightly).toContain("--project=chromium");
    expect(nightly).not.toContain("--project=chromium --grep-invert @visual");
  });
});
