import { describe, expect, it } from "vitest";
import { getViewportForBounds } from "@xyflow/react";
import { CANVAS_MIN_ZOOM } from "./canvasZoom.ts";

// Desktop canvas padding with a minimap and no loop channels (Canvas.tsx fitPadding).
const padding = { top: 24, right: 190, bottom: 140, left: 24 };
const width = 1000;
const height = 700;

describe("canvas min zoom", () => {
  it("lets Fit View fit a wide graph instead of clamping at 85%", () => {
    const bounds = { x: 0, y: 0, width: 3000, height: 900 };
    const { x, y, zoom } = getViewportForBounds(bounds, width, height, CANVAS_MIN_ZOOM, 1, padding);
    expect(zoom).toBeLessThan(0.85);
    // The whole graph lands inside the padded viewport.
    expect(x).toBeGreaterThanOrEqual(padding.left);
    expect(x + bounds.width * zoom).toBeLessThanOrEqual(width - padding.right);
    expect(y).toBeGreaterThanOrEqual(padding.top);
    expect(y + bounds.height * zoom).toBeLessThanOrEqual(height - padding.bottom);
  });

  it("fits an ordinary row of four cards on a ~900px canvas", () => {
    // 4 cards * 240px + 3 gaps * 40px.
    const bounds = { x: 0, y: 0, width: 1080, height: 120 };
    const { zoom } = getViewportForBounds(bounds, 900, height, CANVAS_MIN_ZOOM, 1, padding);
    expect(zoom).toBeLessThan(0.85);
  });
});
