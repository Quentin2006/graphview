import { readFileSync } from "node:fs";
import { getViewportForBounds } from "@xyflow/react";
import { describe, expect, it } from "vitest";

// Q-102: desktop minZoom was 0.85 (decided by the window width). Every fitView
// call passes maxZoom 1 but leaves the floor to the store, and
// getViewportForBounds clamps the computed zoom into [minZoom, maxZoom], so wide
// graphs were only scaled to 85% and stayed clipped; wheel zoom-out was blocked
// at the same floor. The floor must be low on every screen size.
describe("canvas min zoom (Q-102)", () => {
  const tsx = readFileSync(new URL("./Canvas.tsx", import.meta.url), "utf8");
  const expr = tsx.match(/minZoom=\{([^}]+)\}/)?.[1]?.trim() ?? "";

  it("is a fixed low floor, not the window breakpoint", () => {
    expect(expr).not.toMatch(/narrow/);
    expect(Number(expr)).toBeGreaterThan(0);
  });

  it("lets Fit View fit a wide graph in a small canvas", () => {
    const minZoom = Number(expr);
    const padding = { top: 24, right: 190, bottom: 140, left: 24 };
    const width = 1000;
    const height = 700;
    const bounds = { x: 0, y: 0, width: 3000, height: 900 };
    const { zoom } = getViewportForBounds(bounds, width, height, minZoom, 1, padding);
    expect(zoom).toBeLessThan(0.85);
    expect(bounds.width * zoom).toBeLessThanOrEqual(width - padding.left - padding.right + 0.001);
    expect(bounds.height * zoom).toBeLessThanOrEqual(height - padding.top - padding.bottom + 0.001);
  });
});
