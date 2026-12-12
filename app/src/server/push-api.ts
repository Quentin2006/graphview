// Web Push API (design _11 PR3): VAPID public key, device status, subscription upsert/remove
// and a test send. Subscriptions are attacker-influenced input: https only, bounded length,
// no URL credentials, no private/loopback/link-local hosts, strict key lengths, capped count.
// Endpoints and keys are secrets: the API returns counts only and never logs them.

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Hono, type Context } from "hono";
import { isPrivateHost } from "./settings-api.ts";
import { PushStore, PushStoreError, checkPushEndpointShape, checkPushKeys, sendPushEvent } from "./push.ts";
import type { PushEvent } from "../shared/push.ts";

export interface PushApiDeps {
  store?: PushStore;
  /** Test seam: the actual push send (never hits a push service in unit tests). */
  sendEvent?: typeof sendPushEvent;
  now?: () => Date;
  /** Test seam for the endpoint host lookup. */
  resolve?: HostResolver;
}

/** Resolve a hostname to every address it can reach; injectable so tests never touch DNS. */
export type HostResolver = (host: string) => Promise<string[]>;

const defaultResolve: HostResolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((address) => address.address);

/** Longest legal DNS name; longer "hosts" are rejected before any lookup. */
export const MAX_PUSH_HOST_CHARS = 253;
/** A resolver that hangs must not hold the subscription request open. */
export const PUSH_RESOLVE_TIMEOUT_MS = 5_000;

export { checkPushKeys };

/**
 * Returns an error message, or null when the endpoint is acceptable. Beyond the structural check,
 * the host is resolved (bounded in length and time): a public-looking name that resolves to a
 * private address is rejected too. (The connection resolves again later, so this is best-effort
 * against DNS rebinding.)
 */
export async function checkPushEndpoint(
  endpoint: unknown,
  resolve: HostResolver = defaultResolve,
  timeoutMs = PUSH_RESOLVE_TIMEOUT_MS,
): Promise<string | null> {
  const shape = checkPushEndpointShape(endpoint);
  if (shape) return shape;
  const host = new URL(endpoint as string).hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) return null;
  if (host.length > MAX_PUSH_HOST_CHARS) return "endpoint host is too long";
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let addresses: string[];
  try {
    addresses = await Promise.race([
      resolve(host),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { timedOut = true; reject(new Error("resolve timeout")); }, timeoutMs);
      }),
    ]);
  } catch {
    return timedOut ? "endpoint host resolution timed out" : "endpoint host could not be resolved";
  } finally {
    clearTimeout(timer);
  }
  if (addresses.length === 0) return "endpoint host could not be resolved";
  if (addresses.some(isPrivateHost)) return "endpoint must not point to a private, loopback or link-local address";
  return null;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function createPushApi(deps: PushApiDeps = {}) {
  const api = new Hono();
  const store = deps.store ?? new PushStore();
  const sendEvent = deps.sendEvent ?? sendPushEvent;
  const resolve = deps.resolve ?? defaultResolve;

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
    const endpointError = await checkPushEndpoint(b.endpoint, resolve);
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
