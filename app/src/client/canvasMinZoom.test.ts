import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getViewportForBounds } from "@xyflow/react";

// Q-102: a desktop minZoom floor of 0.85 clamped every fitView (getViewportForBounds
// clamps into [minZoom, maxZoom]) and blocked wheel zoom-out, so large or wide
// graphs stayed clipped. The floor must not depend on the window width.
const src = readFileSync(new URL("./Canvas.tsx", import.meta.url), "utf8");
const minZoomExpr = src.match(/minZoom=\{([^}]+)\}/)?.[1]?.trim();
const padding = { top: 24, right: 190, bottom: 140, left: 24 };

function fitsWithin(bounds: { width: number; height: number }, width: number, height: number) {
  const minZoom = Number(minZoomExpr);
  const { x, y, zoom } = getViewportForBounds({ x: 0, y: 0, ...bounds }, width, height, minZoom, 1, padding);
  return {
    zoom,
    inside: x >= 0 && y >= 0 && x + bounds.width * zoom <= width && y + bounds.height * zoom <= height,
  };
}

describe("Canvas minZoom (Q-102)", () => {
  it("uses one low floor on every window width, not the 0.85 desktop floor", () => {
    expect(minZoomExpr).toBe("0.1");
  });

  it("fits a 3000x900 graph into a 1000x700 canvas", () => {
    const { zoom, inside } = fitsWithin({ width: 3000, height: 900 }, 1000, 700);
    expect(zoom).toBeLessThan(0.85);
    expect(inside).toBe(true);
  });

  it("fits a row of four cards (1080px) into a 900px canvas", () => {
    const { zoom, inside } = fitsWithin({ width: 1080, height: 300 }, 900, 700);
    expect(zoom).toBeLessThan(0.85);
    expect(inside).toBe(true);
  });
});
