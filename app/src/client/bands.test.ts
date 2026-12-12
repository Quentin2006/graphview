import { describe, expect, it } from "vitest";
import { computeBands } from "./bands.ts";

const rects = new Map([
  ["a", { x: 0, y: 0, w: 240, h: 56 }],
  ["b", { x: 0, y: 100, w: 240, h: 56 }],
  ["c", { x: 400, y: 0, w: 240, h: 56 }],
]);

describe("computeBands", () => {
  it("wraps a group's nodes with padding", () => {
    const [band] = computeBands([{ key: "lane:x", label: "x", nodeIds: ["a", "b"] }], rects, 10);
    expect(band).toEqual({ key: "lane:x", label: "x", x: -10, y: -10, w: 260, h: 176 });
  });

  it("skips groups with fewer than two placed nodes", () => {
    expect(computeBands([{ key: "one", label: "one", nodeIds: ["a"] }], rects)).toEqual([]);
    expect(computeBands([{ key: "none", label: "none", nodeIds: ["missing", "a"] }], rects)).toEqual([]);
  });

  it("puts the largest band first so nested groups paint on top", () => {
    const bands = computeBands([
      { key: "small", label: "small", nodeIds: ["a", "b"] },
      { key: "big", label: "big", nodeIds: ["a", "b", "c"] },
    ], rects);
    expect(bands.map((b) => b.key)).toEqual(["big", "small"]);
  });
});
