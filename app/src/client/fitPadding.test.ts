import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// Q-105: every fitView path must use the canvas's minimap/loop-aware
// fitPadding. The Controls button (RF default 5%) and the proposed-mode
// fit (12%) used to bypass it, leaving right-edge cards under the minimap.
const src = (p: string) => readFileSync(new URL(p, import.meta.url), "utf8");
const canvas = src("./Canvas.tsx");
const app = src("./App.tsx");

describe("Q-105 fit padding", () => {
  it("Controls fitViewOptions carry the canvas fitPadding", () => {
    expect(canvas).toMatch(/fitViewOptions=\{\{[^}]*padding:\s*fitPadding/);
  });

  it("Canvas publishes its fitPadding to the shared ref App fits with", () => {
    expect(canvas).toMatch(/sharedFitPaddingRef\.current\s*=\s*fitPadding/);
    expect(app).toContain("sharedFitPaddingRef={fitPaddingRef}");
  });

  it("no fitView call in Canvas/App uses a padding other than fitPadding", () => {
    for (const [name, text] of [["Canvas.tsx", canvas], ["App.tsx", app]] as const) {
      const calls = [...text.matchAll(/fitView\(\{([^}]*)\}\)/g)].map((m) => m[1]!);
      expect(calls.length, name).toBeGreaterThan(0);
      for (const opts of calls) expect(opts, `${name}: fitView({${opts}})`).toMatch(/padding:\s*fitPadding/);
    }
  });
});
