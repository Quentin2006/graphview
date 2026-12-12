// Web Push API (design _11 PR3): endpoint/key validation, subscription upsert/remove, status.
import { createECDH } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { PushStore } from "./push.ts";
import { checkPushEndpoint, checkPushKeys, createPushApi, type HostResolver, type PushApiDeps } from "./push-api.ts";

const P256DH = createECDH("prime256v1").generateKeys().toString("base64url");
const AUTH = Buffer.alloc(16, 2).toString("base64url");
const ENDPOINT = "https://push.example.com/sub/abc";
const publicResolve: HostResolver = async () => ["93.184.216.34"];

const makeApi = async (sendEvent?: PushApiDeps["sendEvent"]) => {
  const store = new PushStore(join(await mkdtemp(join(tmpdir(), "gv-push-api-")), "push.json"));
  return { store, api: createPushApi({ store, resolve: publicResolve, ...(sendEvent ? { sendEvent } : {}) }) };
};

const postJson = (api: ReturnType<typeof createPushApi>, path: string, body: unknown, method = "POST") =>
  api.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("push input validation", () => {
  it("accepts only https, credential-free, public endpoints", async () => {
    expect(await checkPushEndpoint(ENDPOINT, publicResolve)).toBeNull();
    expect(await checkPushEndpoint("https://push.example.com./x", publicResolve)).toBeNull(); // trailing dot
    expect(await checkPushEndpoint("http://push.example.com/x", publicResolve)).toContain("https");
    expect(await checkPushEndpoint("https://user:pass@push.example.com/x", publicResolve)).toContain("credentials");
    expect(await checkPushEndpoint("https://localhost/x", publicResolve)).toContain("private");
    expect(await checkPushEndpoint("https://foo.localhost/x", publicResolve)).toContain("private");
    expect(await checkPushEndpoint("https://127.0.0.1/x", publicResolve)).toContain("private");
    expect(await checkPushEndpoint(`https://push.example.com/${"x".repeat(2048)}`, publicResolve)).toContain("too long");
    expect(await checkPushEndpoint(42, publicResolve)).toContain("string");
  });

  it("rejects a public-looking host that resolves to a private address", async () => {
    expect(await checkPushEndpoint(ENDPOINT, async () => ["127.0.0.1"])).toContain("private");
    expect(await checkPushEndpoint(ENDPOINT, async () => ["100.64.0.1"])).toContain("private"); // CGNAT
    expect(await checkPushEndpoint(ENDPOINT, async () => ["::ffff:192.168.1.1"])).toContain("private"); // mapped IPv6
    expect(await checkPushEndpoint(ENDPOINT, async () => { throw new Error("ENOTFOUND"); })).toContain("resolve");
    expect(await checkPushEndpoint(ENDPOINT, async () => [])).toContain("resolve");
  });

  it("bounds the host length and the resolution time", async () => {
    expect(await checkPushEndpoint(`https://${"a".repeat(250)}.example.com/x`, publicResolve)).toContain("host is too long");
    const started = Date.now();
    expect(await checkPushEndpoint(ENDPOINT, () => new Promise(() => {}), 10)).toContain("timed out");
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("requires a 65-byte uncompressed point on P-256 and a 16-byte auth secret", () => {
    expect(checkPushKeys({ p256dh: P256DH, auth: AUTH })).toEqual({ p256dh: P256DH, auth: AUTH });
    expect(checkPushKeys({ p256dh: Buffer.alloc(65).toString("base64url"), auth: AUTH })).toContain("uncompressed");
    // 65 bytes, correct 0x04 prefix, but not on the curve.
    const offCurve = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    expect(checkPushKeys({ p256dh: offCurve, auth: AUTH })).toContain("P-256");
    expect(checkPushKeys({ p256dh: P256DH, auth: Buffer.alloc(8).toString("base64url") })).toContain("auth");
    expect(checkPushKeys(null)).toContain("object");
  });
});

describe("push API", () => {
  it("generates the VAPID public key once and reports status without exposing secrets", async () => {
    const { api } = await makeApi();
    expect(await (await api.request("/push/status")).json()).toEqual({ configured: false, devices: 0 });
    const first = await (await api.request("/push/vapid-public-key")).json() as { publicKey: string };
    const second = await (await api.request("/push/vapid-public-key")).json() as { publicKey: string };
    expect(first.publicKey).toBeTruthy();
    expect(second.publicKey).toBe(first.publicKey);
    expect(first).not.toHaveProperty("privateKey");
    expect(await (await api.request("/push/status")).json()).toEqual({ configured: true, devices: 0 });
  });

  it("upserts and removes a subscription, returning counts only", async () => {
    const { api } = await makeApi();
    const body = { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } };
    expect(await (await postJson(api, "/push/subscriptions", body)).json()).toEqual({ count: 1 });
    expect(await (await postJson(api, "/push/subscriptions", body)).json()).toEqual({ count: 1 });
    expect(await (await api.request("/push/status")).json()).toEqual({ configured: false, devices: 1 });
    const removed = await postJson(api, "/push/subscriptions", { endpoint: ENDPOINT }, "DELETE");
    expect(await removed.json()).toEqual({ count: 0 });
  });

  it("rejects an invalid subscription with 400", async () => {
    const { api } = await makeApi();
    const res = await postJson(api, "/push/subscriptions", { endpoint: "http://insecure.example.com/x", keys: { p256dh: P256DH, auth: AUTH } });
    expect(res.status).toBe(400);
  });

  it("test send reports sent/pruned from the injected sender", async () => {
    const { store, api } = await makeApi(async () => ({ sent: 1, pruned: 1, failed: 0 }));
    await store.vapid();
    expect(await (await api.request("/push/test", { method: "POST" })).json()).toEqual({ sent: 1, pruned: 1 });
  });
});
