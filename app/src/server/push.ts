// ServerNotifier (design _11 PR2): fan-out for canonical PushEvents. PR2 ships the webhook
// leg (ntfy's existing POST, moved here from run.ts) plus injected extra legs; PR3 adds the
// Web Push leg as another injected/default leg without touching callers. Legs are isolated
// (`Promise.allSettled`): one throwing transport never blocks the other. Fire-and-forget:
// notify() never throws, and every leg is tracked in the shared pending set tests drain.

import { createECDH, createHash } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { generateVAPIDKeys, sendNotification } from "web-push";
import { redactSecrets } from "./export.ts";
import { FileCredentialStore, readNotifyWebhookUrl } from "./engine/credentials.ts";
import { acquireFileLock } from "./engine/filelock.ts";
import { pushPath } from "./engine/paths.ts";
import { isPrivateHost } from "./settings-api.ts";
import type { NodeKind } from "../shared/types.ts";
import type { PushEvent } from "../shared/push.ts";

export interface NotifyWebhookPayload {
  event: "needs-you" | "node-failed" | "node-done" | "graph-finished";
  graph: string;
  node: string;
  kind?: NodeKind;
  status: string;
  /** Failure/question head only (~200 chars); never a prompt, transcript or secret. */
  text?: string;
  /** Additive (design _11): canonical event identity for consumers that want dedupe/deep links. */
  id?: string;
  projectId?: string;
  url?: string;
  itemId?: string;
  at: string;
}

export const clipNotifyText = (s: string): string => {
  const t = s.trim();
  return t.length > 200 ? t.slice(0, 200) : t;
};

/** POST one payload as JSON. Throws on transport failure / non-2xx (callers swallow + warn). Exported for tests. */
export async function sendNotifyWebhook(url: string, payload: NotifyWebhookPayload, fetchFn: typeof fetch = fetch): Promise<void> {
  // Failure/question text can carry agent-printed secrets: redact before it leaves the server.
  // redirect:"error" so a redirecting target cannot bounce the POST (and payload) to another host.
  const safePayload = payload.text !== undefined ? { ...payload, text: String(redactSecrets(payload.text)) } : payload;
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(safePayload),
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  try { await res.body?.cancel(); } catch { /* already consumed/closed */ }
  if (!res.ok) throw new Error(`webhook answered HTTP ${res.status}`);
}

/** Canonical event → legacy webhook payload. Existing `event` values are unchanged;
 *  `finished` is the one new value (`graph-finished`); id/projectId/url/itemId are additive. */
export function webhookPayloadFor(event: PushEvent): NotifyWebhookPayload {
  return {
    event: event.kind === "failed" ? "node-failed" : event.kind === "finished" ? "graph-finished" : "needs-you",
    graph: event.graph,
    node: event.node ?? "",
    ...(event.nodeKind ? { kind: event.nodeKind as NodeKind } : {}),
    status: event.status ?? (event.kind === "failed" ? "failed" : event.kind === "finished" ? "done" : "needs-user"),
    text: clipNotifyText(event.body),
    id: event.id,
    projectId: event.projectId,
    url: event.url,
    ...(event.itemId ? { itemId: event.itemId } : {}),
    at: event.at,
  };
}

// In-flight notifies (webhook legs and injected legs), so tests can flush them.
// Module-level: one engine per process in practice.
const pendingServerNotifies = new Set<Promise<void>>();

export function trackServerNotify(p: Promise<void>): void {
  const tracked = p.finally(() => { pendingServerNotifies.delete(tracked); });
  pendingServerNotifies.add(tracked);
}

/** Test seam: resolve once every notify fired so far has settled. */
export async function drainServerNotifiesForTests(): Promise<void> {
  while (pendingServerNotifies.size) await Promise.allSettled([...pendingServerNotifies]);
}

/** Legacy name kept for existing tests/callers (run.ts re-exports it). Same pending set. */
export const drainNotifyWebhooksForTests = drainServerNotifiesForTests;

/**
 * Durable ledger claim (design _11 PR2): insert `id` into a run doc's `notifiedKeys` and
 * report whether this caller claimed it. Claim-before-dispatch, mirroring the lifecycle
 * hooks' persisted-terminalHook dedupe: a replay or restart finds the key and skips.
 * shortcut: a crash between claim and send loses that one notification (no outbox, by
 * design); PR5's boot sweep only re-dispatches keys absent from this ledger.
 */
export function claimNotifiedKey(keys: Record<string, string>, id: string, at: string): boolean {
  if (id in keys) return false;
  keys[id] = at;
  return true;
}

/**
 * Claim-then-dispatch: a rejected claim (failed ledger commit) is not a claim, so nothing
 * dispatches. Returns whether the claim persisted.
 */
export async function claimThenDispatch(claim: () => Promise<boolean>, dispatch: () => Promise<void>): Promise<boolean> {
  const claimed = await claim().catch(() => false);
  if (claimed) await dispatch();
  return claimed;
}

export interface ServerNotifierOptions {
  /** Re-read per fire (presence = enabled), exactly as the webhook behaved in run.ts. */
  readWebhookUrl?: () => Promise<string | undefined>;
  webhookFetch?: typeof fetch;
  /** Extra transports (PR3's Web Push sender); each runs isolated from the webhook leg. */
  legs?: Array<(event: PushEvent) => Promise<void>>;
}

export class ServerNotifier {
  readonly #readWebhookUrl?: () => Promise<string | undefined>;
  readonly #webhookFetch: typeof fetch;
  readonly #legs: Array<(event: PushEvent) => Promise<void>>;

  constructor(opts: ServerNotifierOptions = {}) {
    this.#readWebhookUrl = opts.readWebhookUrl;
    this.#webhookFetch = opts.webhookFetch ?? ((input, init) => fetch(input, init));
    this.#legs = opts.legs ?? [];
  }

  /** Fire one event at every leg. Never throws; tracked for `drainServerNotifiesForTests`. */
  notify(event: PushEvent): Promise<void> {
    const webhook = async () => {
      if (!this.#readWebhookUrl) return;
      const url = await this.#readWebhookUrl();
      if (!url) return;
      try {
        await sendNotifyWebhook(url, webhookPayloadFor(event), this.#webhookFetch);
      } catch (e) {
        // Name/status only around the URL: it is a secret-ish topic path, never logged.
        const why = e instanceof Error ? e.message.split(url).join("[webhook]") : "unknown error";
        console.warn(`[graphview] webhook ${event.kind} for ${event.graph}/${event.node ?? ""} failed: ${why}`);
      }
    };
    const run = (async () => {
      // Wrap each leg so a synchronous throw is a handled rejection, not an unhandled one.
      const legs = this.#legs.map((leg) => Promise.resolve().then(() => leg(event)));
      const settled = await Promise.allSettled([webhook(), ...legs]);
      for (const s of settled) if (s.status === "rejected")
        console.warn(`[graphview] notify leg for ${event.id} failed: ${s.reason instanceof Error ? s.reason.message : "unknown error"}`);
    })();
    trackServerNotify(run);
    return run;
  }
}

/** Default file-backed notifier (webhook + Web Push legs), for seams outside the run
 *  engine (proposal stored in architect.ts). Singleton: legs are stateless, URL re-read per fire. */
let defaultNotifier: ServerNotifier | undefined;
export function notifyDefault(event: PushEvent): void {
  defaultNotifier ??= new ServerNotifier({
    readWebhookUrl: () => readNotifyWebhookUrl(new FileCredentialStore()),
    legs: [pushNotifyLeg()],
  });
  void defaultNotifier.notify(event);
}

// ---- Web Push transport (design _11 PR3) ------------------------------------------------

export const MAX_PUSH_SUBSCRIPTIONS = 20;
export const MAX_PUSH_ENDPOINT_CHARS = 2048;
export const DEFAULT_VAPID_SUBJECT = "mailto:graphview@localhost";
/** The configured VAPID subject, read fresh so an env change applies without regenerating keys.
 *  Blank counts as unset: an empty subject is invalid and must never be persisted. */
export const vapidSubject = (): string => process.env.GRAPHVIEW_VAPID_SUBJECT?.trim() || DEFAULT_VAPID_SUBJECT;
const P256DH_BYTES = 65;
const AUTH_BYTES = 16;
const VAPID_PRIVATE_BYTES = 32;

export interface PushKeys {
  p256dh: string;
  auth: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const decodedBytes = (value: unknown): Buffer | null => {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return null;
  return Buffer.from(value, "base64url");
};

/** True for a 65-byte uncompressed point that actually lies on P-256 (computeSecret rejects off-curve). */
function isP256PublicKey(value: unknown): boolean {
  const bytes = decodedBytes(value);
  if (!bytes || bytes.length !== P256DH_BYTES || bytes[0] !== 0x04) return false;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    ecdh.computeSecret(bytes);
    return true;
  } catch {
    return false;
  }
}

/** Returns the checked keys, or an error message. p256dh is a point on P-256, auth 16 bytes. */
export function checkPushKeys(keys: unknown): PushKeys | string {
  if (!isRecord(keys)) return "keys must be an object with p256dh and auth";
  if (!isP256PublicKey(keys.p256dh)) return `keys.p256dh must be a ${P256DH_BYTES}-byte uncompressed P-256 public key`;
  if (decodedBytes(keys.auth)?.length !== AUTH_BYTES) return `keys.auth must be a ${AUTH_BYTES}-byte secret`;
  return { p256dh: keys.p256dh as string, auth: keys.auth as string };
}

/** Structural endpoint check (no DNS): https, bounded, no credentials, not a private/local literal. */
export function checkPushEndpointShape(endpoint: unknown): string | null {
  if (typeof endpoint !== "string" || !endpoint) return "endpoint must be a non-empty string";
  if (endpoint.length > MAX_PUSH_ENDPOINT_CHARS) return `endpoint is too long (max ${MAX_PUSH_ENDPOINT_CHARS} characters)`;
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return "endpoint must be a valid https URL";
  }
  if (parsed.protocol !== "https:") return "endpoint must be a valid https URL";
  if (parsed.username || parsed.password) return "endpoint must not carry URL credentials";
  if (isPrivateHost(parsed.hostname.replace(/^\[|\]$/g, ""))) return "endpoint must not point to a private, loopback or link-local address";
  return null;
}

export interface PushSubscriptionRecord {
  /** sha256(endpoint)[0:16]; the only subscription identifier ever logged or returned. */
  id: string;
  endpoint: string;
  keys: PushKeys;
  createdAt: string;
  lastSeenAt: string;
  userLogin?: string;
  originHost?: string;
  ua?: string;
}

export interface PushVapid {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface PushData {
  version: 1;
  vapid?: PushVapid;
  subscriptions: PushSubscriptionRecord[];
}

export class PushStoreError extends Error {}

const emptyPushData = (): PushData => ({ version: 1, subscriptions: [] });

/** Stable, non-reversible subscription id: the endpoint is a secret and never appears in a log. */
export const pushSubscriptionId = (endpoint: string): string => createHash("sha256").update(endpoint).digest("hex").slice(0, 16);

/** A stored subscription is only as trustworthy as the file: re-check shape, id and keys on read. */
const isStoredSubscription = (v: unknown): v is PushSubscriptionRecord => {
  if (!isRecord(v)) return false;
  if (typeof v.endpoint !== "string" || checkPushEndpointShape(v.endpoint)) return false;
  if (typeof v.id !== "string" || v.id !== pushSubscriptionId(v.endpoint)) return false;
  if (typeof checkPushKeys(v.keys) === "string") return false;
  if (typeof v.createdAt !== "string" || typeof v.lastSeenAt !== "string") return false;
  return [v.userLogin, v.originHost, v.ua].every((x) => x === undefined || typeof x === "string");
};

/** The key pair is what must survive: an empty/absent subject is repaired by the next vapid() call. */
const isStoredVapid = (v: unknown): v is PushVapid => isRecord(v)
  && isP256PublicKey(v.publicKey)
  && decodedBytes(v.privateKey)?.length === VAPID_PRIVATE_BYTES
  && (v.subject === undefined || typeof v.subject === "string");

/**
 * File-backed Web Push state: ~/.config/graphview/push.json (0600, dir 0700), shared by every
 * project engine in this config dir. Writes are serialized in-process and across processes by
 * the same lock/atomic-rename pattern as FileCredentialStore. Endpoints and keys are secrets:
 * callers get them only to send, the API returns counts.
 */
export class PushStore {
  #chain: Promise<unknown> = Promise.resolve();
  readonly path: string;

  constructor(path = pushPath()) {
    this.path = path;
  }

  async #load(): Promise<PushData> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyPushData();
      throw error;
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const v = isRecord(parsed) ? parsed : {};
      // A legacy/blank subject keeps the key pair (regenerating it would silently invalidate every
      // subscription); vapid() rewrites the subject on the next call.
      const vapid = isStoredVapid(v.vapid) ? { ...v.vapid, subject: v.vapid.subject ?? "" } : undefined;
      // Drop entries a hand-edited/corrupt file could carry (off-curve keys retry forever, private hosts leak).
      return {
        version: 1,
        ...(vapid ? { vapid } : {}),
        subscriptions: Array.isArray(v.subscriptions) ? v.subscriptions.filter(isStoredSubscription) : [],
      };
    } catch {
      // Corrupt file: recover empty and let the next write replace it. Contents are never logged (secrets).
      console.warn("[graphview] push.json is corrupt; starting with no push subscriptions");
      return emptyPushData();
    }
  }

  async #withLock<T>(fn: () => Promise<T>): Promise<T> {
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const release = await acquireFileLock(`${this.path}.lock`, { waitMs: 30_000 });
    try {
      return await fn();
    } finally {
      await release();
    }
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(() => this.#withLock(fn));
    this.#chain = run.catch(() => undefined);
    return run;
  }

  async #save(data: PushData): Promise<void> {
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      const handle = await open(tmp, "w", 0o600);
      try {
        await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`);
        await handle.chmod(0o600);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await rename(tmp, this.path);
      const dirHandle = await open(dirname(this.path), "r");
      await dirHandle.sync().catch(() => undefined);
      await dirHandle.close();
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  async #modify<T>(fn: (data: PushData) => T | Promise<T>): Promise<T> {
    return this.#serial(async () => {
      const data = await this.#load();
      const result = await fn(data);
      await this.#save(data);
      return result;
    });
  }

  async read(): Promise<PushData> {
    return this.#load();
  }

  /** VAPID keys, generated and persisted once; the configured subject is refreshed when it changes. */
  async vapid(): Promise<PushVapid> {
    const subject = vapidSubject();
    const stored = (await this.#load()).vapid;
    if (stored?.subject === subject) return stored;
    return this.#modify((data) => {
      data.vapid = { ...(data.vapid ?? generateVAPIDKeys()), subject };
      return data.vapid;
    });
  }

  async status(): Promise<{ configured: boolean; devices: number }> {
    const data = await this.#load();
    return { configured: !!data.vapid, devices: data.subscriptions.length };
  }

  /** Idempotent upsert by endpoint; throws PushStoreError past the device cap. Returns the device count. */
  async add(input: { endpoint: string; keys: PushKeys; userLogin?: string; originHost?: string; ua?: string }, now = new Date()): Promise<number> {
    return this.#modify((data) => {
      const at = now.toISOString();
      const existing = data.subscriptions.find((s) => s.endpoint === input.endpoint);
      if (existing) {
        existing.keys = input.keys;
        existing.lastSeenAt = at;
        if (input.userLogin) existing.userLogin = input.userLogin;
        if (input.originHost) existing.originHost = input.originHost;
        if (input.ua) existing.ua = input.ua;
        return data.subscriptions.length;
      }
      if (data.subscriptions.length >= MAX_PUSH_SUBSCRIPTIONS)
        throw new PushStoreError(`too many devices (max ${MAX_PUSH_SUBSCRIPTIONS})`);
      data.subscriptions.push({
        id: pushSubscriptionId(input.endpoint),
        endpoint: input.endpoint,
        keys: input.keys,
        createdAt: at,
        lastSeenAt: at,
        ...(input.userLogin ? { userLogin: input.userLogin } : {}),
        ...(input.originHost ? { originHost: input.originHost } : {}),
        ...(input.ua ? { ua: input.ua } : {}),
      });
      return data.subscriptions.length;
    });
  }

  async remove(endpoint: string): Promise<number> {
    return this.#modify((data) => {
      data.subscriptions = data.subscriptions.filter((s) => s.endpoint !== endpoint);
      return data.subscriptions.length;
    });
  }
}

export interface PushPayload {
  id: string;
  kind: PushEvent["kind"];
  projectId: string;
  graph: string;
  node?: string;
  itemId?: string;
  title: string;
  body: string;
  url: string;
  actions?: PushEvent["actions"];
  at: string;
}

/** What the service worker shows. Event content only: no endpoint, keys or other secrets. */
export function pushPayloadFor(event: PushEvent): PushPayload {
  return {
    id: event.id,
    kind: event.kind,
    projectId: event.projectId,
    graph: event.graph,
    ...(event.node ? { node: event.node } : {}),
    ...(event.itemId ? { itemId: event.itemId } : {}),
    title: event.title,
    body: clipNotifyText(event.body),
    url: event.url,
    ...(event.actions?.length ? { actions: event.actions } : {}),
    at: event.at,
  };
}

/** The one web-push call; injectable so tests never touch a real push service. */
export type PushSender = (
  sub: PushSubscriptionRecord,
  payload: string,
  options: { TTL: number; urgency: "high" | "normal"; topic: string; vapidDetails: PushVapid; timeout: number },
) => Promise<unknown>;

export const DEFAULT_PUSH_TIMEOUT_MS = 10_000;

export interface PushSendOptions {
  store?: PushStore;
  send?: PushSender;
  sleep?: (ms: number) => Promise<void>;
  retryDelaysMs?: number[];
  timeoutMs?: number;
  warn?: (message: string) => void;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const pushStatus = (error: unknown): number | undefined => {
  const code = (error as { statusCode?: unknown } | null)?.statusCode;
  return typeof code === "number" ? code : undefined;
};
const PRUNE_PUSH_STATUS = new Set([404, 410]);
const retryPushStatus = (status: number): boolean => status === 403 || status === 429 || status >= 500;

/**
 * Push one event to every stored subscription. 404/410 prunes the subscription; 403/429/5xx
 * retries in memory (5s→30s→2m) then drops. Logs the subscription id and status only.
 */
export async function sendPushEvent(event: PushEvent, opts: PushSendOptions = {}): Promise<{ sent: number; pruned: number; failed: number }> {
  const store = opts.store ?? new PushStore();
  const data = await store.read();
  const result = { sent: 0, pruned: 0, failed: 0 };
  if (!data.vapid || data.subscriptions.length === 0) return result;
  const send: PushSender = opts.send ?? ((sub, payload, options) => sendNotification(
    { endpoint: sub.endpoint, keys: sub.keys },
    payload,
    { TTL: options.TTL, urgency: options.urgency, topic: options.topic, vapidDetails: options.vapidDetails, timeout: options.timeout },
  ));
  const sleep = opts.sleep ?? defaultSleep;
  const delays = opts.retryDelaysMs ?? [5_000, 30_000, 120_000];
  const warn = opts.warn ?? ((message: string) => console.warn(message));
  const payload = JSON.stringify(pushPayloadFor(event));
  const options = {
    TTL: event.kind === "finished" ? 600 : 3_600,
    urgency: (event.kind === "needs-you" ? "high" : "normal") as "high" | "normal",
    // Undelivered duplicates of one event collapse in the push service.
    topic: createHash("sha256").update(event.id).digest("hex").slice(0, 16),
    vapidDetails: { ...data.vapid, subject: vapidSubject() },
    // Bounded socket timeout: a hung push service is a transient failure, not a 135 s stall per attempt.
    timeout: opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS,
  };
  for (const sub of data.subscriptions) {
    for (let attempt = 0; ; attempt++) {
      try {
        await send(sub, payload, options);
        result.sent++;
        break;
      } catch (error) {
        const status = pushStatus(error);
        if (status !== undefined && PRUNE_PUSH_STATUS.has(status)) {
          await store.remove(sub.endpoint).catch(() => undefined);
          result.pruned++;
          break;
        }
        if ((status === undefined || retryPushStatus(status)) && attempt < delays.length) {
          await sleep(delays[attempt]!);
          continue;
        }
        result.failed++;
        warn(`[graphview] push ${sub.id} failed: ${status === undefined ? "network error" : `HTTP ${status}`}`);
        break;
      }
    }
  }
  return result;
}

/** ServerNotifier leg: push every stored subscription. Never throws by itself (the notifier isolates legs). */
export function pushNotifyLeg(opts: PushSendOptions = {}): (event: PushEvent) => Promise<void> {
  return async (event) => {
    await sendPushEvent(event, opts);
  };
}
