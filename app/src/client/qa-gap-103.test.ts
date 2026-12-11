import { describe, expect, it } from "vitest";
import { canvasFitPadding } from "./Canvas.tsx";
import { LOOP_LABEL_MAX_WIDTH, loopChannelX, loopReserve } from "./shapes.ts";

// Q-103: on phone width the fit padding collapsed to a single 16, dropping the
// loop side-channel allowance, so loop edges and their labels were clipped.

describe("Q-103 fit padding reserves loop side channels", () => {
  it("derives the reserve from the outermost channel plus the label", () => {
    expect(loopReserve(0)).toBe(0);
    expect(loopReserve(1)).toBe(loopChannelX(0, 0) + LOOP_LABEL_MAX_WIDTH / 2);
    expect(loopReserve(3) - loopReserve(2)).toBe(loopChannelX(0, 1) - loopChannelX(0, 0));
  });

  it("keeps the loop channel and its label inside a fitted phone viewport", () => {
    const padding = canvasFitPadding(true, 1, false);
    expect(padding).toMatchObject({ top: 16, bottom: 16, left: 16 });
    // The fit puts the rightmost card edge at W - right; the channel must still be < W.
    expect(padding.right).toBeGreaterThanOrEqual(16 + loopChannelX(0, 0));
    expect(loopChannelX(0, 0)).toBeLessThan(padding.right);
  });

  it("grows with each extra loop and stays flat without loops", () => {
    expect(canvasFitPadding(true, 0, false).right).toBe(16);
    expect(canvasFitPadding(true, 2, false).right - canvasFitPadding(true, 1, false).right).toBe(loopChannelX(0, 1) - loopChannelX(0, 0));
  });

  it("keeps the desktop minimap and loop terms", () => {
    expect(canvasFitPadding(false, 0, true).right).toBe(226);
    expect(canvasFitPadding(false, 1, false).right).toBe(24 + loopReserve(1));
    expect(canvasFitPadding(false, 1, false).top).toBe(32);
  });
});
