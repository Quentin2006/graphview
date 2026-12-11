import { describe, expect, it } from "vitest";
import { hardenSource, handoffPath, SOURCE_CAPS, truncate, uniqueSlug } from "./common.ts";

describe("importer core", () => {
  it("dedupes and caps slugs", () => {
    const taken = new Set<string>();
    expect(uniqueSlug("My Node!", taken)).toBe("my-node");
    expect(uniqueSlug("My Node!", taken)).toBe("my-node-2");
    expect(uniqueSlug("My Node!", taken)).toBe("my-node-3");
    const long = uniqueSlug("word ".repeat(40), new Set(), 63);
    expect(long.length).toBeLessThanOrEqual(63);
    expect(long).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
    expect(uniqueSlug("🚀", new Set())).toBe("node");
  });

  it("keeps route names within 32 chars", () => {
    const route = uniqueSlug("a-very-long-route-name-that-keeps-going-and-going", new Set(), 32);
    expect(route.length).toBeLessThanOrEqual(32);
    expect(route).toMatch(/^[a-z0-9][a-z0-9-]{0,31}$/);
  });

  it("builds relative handoff paths", () => {
    expect(handoffPath("fetch-pr")).toBe("handoffs/fetch-pr.md");
  });

  it("truncates with an ellipsis", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abc", 4)).toBe("abc");
  });

  it("blocks over-deep input instead of recursing forever", () => {
    let deep: unknown = "leaf";
    for (let i = 0; i < SOURCE_CAPS.maxDepth + 5; i++) deep = { nested: deep };
    expect(hardenSource(deep).problem).toContain("nested more than");
  });

  it("drops prototype keys and counts them", () => {
    const r = hardenSource(JSON.parse('{"__proto__":{"x":1},"constructor":{},"ok":true}'));
    expect(r.droppedKeys).toBe(2);
    expect(r.value).toEqual({ ok: true });
  });

  it("blocks oversized strings", () => {
    expect(hardenSource({ s: "a".repeat(SOURCE_CAPS.maxString + 1) }).problem).toContain("longer than");
  });
});
