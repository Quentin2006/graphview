// ServerNotifier (design _11 PR2): fan-out for canonical PushEvents. PR2 ships the webhook
// leg (ntfy's existing POST, moved here from run.ts) plus injected extra legs; PR3 adds the
// Web Push leg as another injected/default leg without touching callers. Legs are isolated
// (`Promise.allSettled`): one throwing transport never blocks the other. Fire-and-forget:
// notify() never throws, and every leg is tracked in the shared pending set tests drain.

import { redactSecrets } from "./export.ts";
import { FileCredentialStore, readNotifyWebhookUrl } from "./engine/credentials.ts";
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

/** Default file-backed notifier (webhook leg only until PR3), for seams outside the run
 *  engine (proposal stored in architect.ts). Singleton: legs are stateless, URL re-read per fire. */
let defaultNotifier: ServerNotifier | undefined;
export function notifyDefault(event: PushEvent): void {
  defaultNotifier ??= new ServerNotifier({
    readWebhookUrl: () => readNotifyWebhookUrl(new FileCredentialStore()),
  });
  void defaultNotifier.notify(event);
}
