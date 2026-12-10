import { describe, expect, it, vi } from "vitest";
import { checkImportUrl, fetchGraphFromUrl } from "./url-import.ts";

const jsonRes = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });

describe("checkImportUrl", () => {
  it("accepts a public https URL", () => {
    expect(checkImportUrl("https://example.com/graph.json").ok).toBe(true);
  });
  it("rejects http, credentials, bad URLs and overlong URLs", () => {
    expect(checkImportUrl("http://example.com/graph.json")).toMatchObject({ ok: false });
    expect(checkImportUrl("https://user:pass@example.com/graph.json")).toMatchObject({ ok: false });
    expect(checkImportUrl("not a url")).toMatchObject({ ok: false });
    expect(checkImportUrl(`https://example.com/${"a".repeat(2100)}`)).toMatchObject({ ok: false });
    expect(checkImportUrl("")).toMatchObject({ ok: false });
  });
  it("rejects private, loopback and link-local literal hosts", () => {
    for (const u of [
      "https://127.0.0.1/graph.json", "https://10.0.0.5/graph.json", "https://172.16.0.1/graph.json",
      "https://172.31.255.255/graph.json", "https://192.168.1.1/graph.json", "https://169.254.1.1/graph.json",
      "https://100.64.0.1/graph.json", "https://0.0.0.0/graph.json", "https://localhost/graph.json",
      "https://sub.localhost/graph.json", "https://[::1]/graph.json", "https://[fe80::1]/graph.json",
      "https://[fd00::1]/graph.json", "https://2130706433/graph.json",
    ]) expect(checkImportUrl(u).ok, u).toBe(false);
    expect(checkImportUrl("https://172.32.0.1/graph.json").ok).toBe(true); // just outside 172.16/12
  });
});

describe("fetchGraphFromUrl", () => {
  it("parses a JSON graph from a 200", async () => {
    const f = vi.fn(async (..._a: unknown[]) => jsonRes({ name: "g" }));
    const r = await fetchGraphFromUrl("https://example.com/g.json", f as unknown as typeof fetch);
    expect(r).toEqual({ ok: true, value: { name: "g" } });
    expect(f.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });
  it("rejects non-JSON and non-2xx answers", async () => {
    expect(await fetchGraphFromUrl("https://example.com/g", (async () => new Response("hi")) as typeof fetch))
      .toMatchObject({ ok: false, status: 502 });
    expect(await fetchGraphFromUrl("https://example.com/g", (async () => new Response("", { status: 404 })) as typeof fetch))
      .toMatchObject({ ok: false, status: 502 });
  });
  it("enforces the size cap by header and by body", async () => {
    const big = "x".repeat(1024 * 1024 + 1);
    expect(await fetchGraphFromUrl("https://example.com/g", (async () => new Response(big)) as typeof fetch))
      .toMatchObject({ ok: false, status: 502 });
    const hdr = async () => new Response("{}", { headers: { "content-length": String(2 * 1024 * 1024) } });
    expect(await fetchGraphFromUrl("https://example.com/g", hdr as typeof fetch)).toMatchObject({ ok: false, status: 502 });
  });
  it("follows an https redirect but refuses a redirect to a private or http target", async () => {
    const okFetch = vi.fn(async (_u: unknown, init?: RequestInit) =>
      (init as never) && (okFetch.mock.calls.length === 1)
        ? new Response("", { status: 302, headers: { location: "https://cdn.example.invalid/g.json" } })
        : jsonRes({ name: "g" }));
    expect((await fetchGraphFromUrl("https://example.com/g.json", okFetch as unknown as typeof fetch)).ok).toBe(true);

    const toPrivate = async () => new Response("", { status: 302, headers: { location: "https://127.0.0.1/g.json" } });
    expect(await fetchGraphFromUrl("https://example.com/g.json", toPrivate as typeof fetch)).toMatchObject({ ok: false, status: 400 });
    const toHttp = async () => new Response("", { status: 302, headers: { location: "http://example.com/g.json" } });
    expect(await fetchGraphFromUrl("https://example.com/g.json", toHttp as typeof fetch)).toMatchObject({ ok: false, status: 400 });
  });
  it("reports timeouts as 502 without leaking the URL", async () => {
    const boom = async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); };
    const r = await fetchGraphFromUrl("https://example.com/g.json", boom as typeof fetch);
    expect(r).toMatchObject({ ok: false, status: 502 });
    if (!r.ok) expect(r.errors.join()).not.toContain("example.com");
  });
});
