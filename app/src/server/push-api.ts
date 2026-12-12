// Web Push API (design _11 PR3): VAPID public key, device status, subscription upsert/remove
// and a test send. Subscriptions are attacker-influenced input: https only, bounded length,
// no URL credentials, no private/loopback/link-local hosts, strict key lengths, capped count.
// Endpoints and keys are secrets: the API returns counts only and never logs them.

import { Hono, type Context } from "hono";
import { isPrivateHost } from "./settings-api.ts";
import { PushStore, PushStoreError, sendPushEvent, type PushKeys } from "./push.ts";
import type { PushEvent } from "../shared/push.ts";

export interface PushApiDeps {
  store?: PushStore;
  /** Test seam: the actual push send (never hits a push service in unit tests). */
  sendEvent?: typeof sendPushEvent;
  now?: () => Date;
}

const MAX_ENDPOINT_CHARS = 2048;
const P256DH_BYTES = 65;
const AUTH_BYTES = 16;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const decodedLength = (value: string): number | null => {
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  try {
    return Buffer.from(value, "base64url").length;
  } catch {
    return null;
  }
};

/** Returns an error message, or null when the endpoint is acceptable. */
export function checkPushEndpoint(endpoint: unknown): string | null {
  if (typeof endpoint !== "string" || !endpoint) return "endpoint must be a non-empty string";
  if (endpoint.length > MAX_ENDPOINT_CHARS) return `endpoint is too long (max ${MAX_ENDPOINT_CHARS} characters)`;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "endpoint must be a valid https URL";
  }
  if (parsed.protocol !== "https:") return "endpoint must be a valid https URL";
  if (parsed.username || parsed.password) return "endpoint must not carry URL credentials";
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isPrivateHost(host)) return "endpoint must not point to a private, loopback or link-local address";
  return null;
}

/** Returns the checked keys, or an error message. p256dh is an uncompressed P-256 point, auth 16 bytes. */
export function checkPushKeys(keys: unknown): PushKeys | string {
  if (!isRecord(keys)) return "keys must be an object with p256dh and auth";
  const { p256dh, auth } = keys;
  if (typeof p256dh !== "string" || decodedLength(p256dh) !== P256DH_BYTES || Buffer.from(p256dh, "base64url")[0] !== 0x04)
    return `keys.p256dh must be a ${P256DH_BYTES}-byte uncompressed P-256 public key`;
  if (typeof auth !== "string" || decodedLength(auth) !== AUTH_BYTES)
    return `keys.auth must be a ${AUTH_BYTES}-byte secret`;
  return { p256dh, auth };
}

export function createPushApi(deps: PushApiDeps = {}) {
  const api = new Hono();
  const store = deps.store ?? new PushStore();
  const sendEvent = deps.sendEvent ?? sendPushEvent;

  const bad = (c: Context, errors: string | string[], status: 400 | 409 = 400) =>
    c.json({ errors: Array.isArray(errors) ? errors : [errors] }, status);

  async function body(c: Context): Promise<Record<string, unknown> | null> {
    try {
      const v: unknown = await c.req.json();
      return isRecord(v) ? v : null;
    } catch {
      return null;
    }
  }

  // The public key is generated (and persisted) on first request; the private half never leaves the server.
  api.get("/push/vapid-public-key", async (c) => c.json({ publicKey: (await store.vapid()).publicKey }));

  api.get("/push/status", async (c) => c.json(await store.status()));

  api.post("/push/subscriptions", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object like {\"endpoint\": \"https://...\", \"keys\": {...}}");
    const endpointError = checkPushEndpoint(b.endpoint);
    if (endpointError) return bad(c, endpointError);
    const keys = checkPushKeys(b.keys);
    if (typeof keys === "string") return bad(c, keys);
    const userLogin = c.req.header("tailscale-user-login");
    const originHost = new URL(b.endpoint as string).host;
    try {
      const count = await store.add({
        endpoint: b.endpoint as string,
        keys,
        ...(userLogin ? { userLogin } : {}),
        originHost,
        ...(c.req.header("user-agent") ? { ua: c.req.header("user-agent") } : {}),
      }, deps.now?.() ?? new Date());
      return c.json({ count });
    } catch (e) {
      if (e instanceof PushStoreError) return bad(c, e.message, 409);
      throw e;
    }
  });

  api.delete("/push/subscriptions", async (c) => {
    const b = await body(c);
    if (!b || typeof b.endpoint !== "string" || !b.endpoint) return bad(c, "body must be a JSON object like {\"endpoint\": \"https://...\"}");
    return c.json({ count: await store.remove(b.endpoint) });
  });

  // Test send to every stored device; the caller is not a target. No subscription = nothing sent.
  api.post("/push/test", async (c) => {
    const at = (deps.now?.() ?? new Date()).toISOString();
    const event: PushEvent = {
      id: `test-${at}`,
      kind: "needs-you",
      projectId: "test",
      graph: "",
      title: "Graphview test",
      body: "Push notifications are working.",
      url: "/",
      at,
    };
    const { sent, pruned } = await sendEvent(event, { store });
    return c.json({ sent, pruned });
  });

  return api;
}
