import { afterEach, describe, expect, it, vi } from "vitest";
import { projectApi } from "./api.ts";

afterEach(() => vi.restoreAllMocks());

describe("importGraphFromUrl", () => {
  it("POSTs the URL to the project's import/url route", async () => {
    const seen: { url?: string; body?: string } = {};
    vi.stubGlobal("fetch", vi.fn(async (url: unknown, init?: RequestInit) => {
      seen.url = String(url);
      seen.body = String(init?.body ?? "");
      return new Response(JSON.stringify({ name: "g", title: "G" }), { status: 201, headers: { "content-type": "application/json" } });
    }));
    const r = await projectApi("proj1").importGraphFromUrl("https://example.com/g.json");
    expect(r).toEqual({ name: "g", title: "G" });
    expect(seen.url ?? "").toContain("/projects/proj1/graphs/import/url");
    expect(JSON.parse(seen.body ?? "")).toEqual({ url: "https://example.com/g.json" });
  });
});
