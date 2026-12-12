// Web Push API (design _11 PR3): endpoint/key validation, subscription upsert/remove, status.
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { PushStore } from "./push.ts";
import { checkPushEndpoint, checkPushKeys, createPushApi, type PushApiDeps } from "./push-api.ts";

const P256DH = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
const AUTH = Buffer.alloc(16, 2).toString("base64url");
const ENDPOINT = "https://push.example.com/sub/abc";

const makeApi = async (sendEvent?: PushApiDeps["sendEvent"]) => {
  const store = new PushStore(join(await mkdtemp(join(tmpdir(), "gv-push-api-")), "push.json"));
  return { store, api: createPushApi({ store, ...(sendEvent ? { sendEvent } : {}) }) };
};

const postJson = (api: ReturnType<typeof createPushApi>, path: string, body: unknown, method = "POST") =>
  api.request(path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("push input validation", () => {
  it("accepts only https, credential-free, public endpoints", () => {
    expect(checkPushEndpoint(ENDPOINT)).toBeNull();
    expect(checkPushEndpoint("http://push.example.com/x")).toContain("https");
    expect(checkPushEndpoint("https://user:pass@push.example.com/x")).toContain("credentials");
    expect(checkPushEndpoint("https://localhost/x")).toContain("private");
    expect(checkPushEndpoint("https://127.0.0.1/x")).toContain("private");
    expect(checkPushEndpoint(`https://push.example.com/${"x".repeat(2048)}`)).toContain("too long");
    expect(checkPushEndpoint(42)).toContain("string");
  });

  it("requires a 65-byte uncompressed P-256 point and a 16-byte auth secret", () => {
    expect(checkPushKeys({ p256dh: P256DH, auth: AUTH })).toEqual({ p256dh: P256DH, auth: AUTH });
    expect(checkPushKeys({ p256dh: Buffer.alloc(65).toString("base64url"), auth: AUTH })).toContain("uncompressed");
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
