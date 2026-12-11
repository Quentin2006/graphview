import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-104: fit padding on the right must reserve the minimap's full footprint
// (width + margin-right in canvas.css), or fitted cards sit underneath it.
describe("canvas fit padding vs minimap (Q-104)", () => {
  const css = readFileSync(new URL("./canvas.css", import.meta.url), "utf8");
  const tsx = readFileSync(new URL("./Canvas.tsx", import.meta.url), "utf8");

  const minimap = css.match(/\.react-flow__minimap \{[^}]*margin-right: (\d+)px; width: (\d+)px/);
  const fitRight = tsx.match(/\(minimapShown \? (\d+) : 24\)/);

  it("reserves at least the minimap's width + margin-right", () => {
    expect(minimap, "minimap CSS rule").not.toBeNull();
    expect(fitRight, "minimap fit padding in Canvas.tsx").not.toBeNull();
    const occupied = Number(minimap![2]) + Number(minimap![1]); // width + margin-right
    expect(Number(fitRight![1])).toBeGreaterThanOrEqual(occupied);
  });

  it("clears the minimap on a width-limited 1000px canvas", () => {
    const occupied = Number(minimap![2]) + Number(minimap![1]);
    // Content's right edge lands at W - fitRight; minimap starts at W - occupied.
    expect(1000 - Number(fitRight![1])).toBeLessThanOrEqual(1000 - occupied);
  });
});
