// ServerNotifier (design _11 PR2): canonical-event → webhook payload mapping, leg isolation,
// and the notifiedKeys ledger claim. Web Push transport/store/sender (PR3) below.
import { createECDH } from "node:crypto";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VAPID_SUBJECT, MAX_PUSH_SUBSCRIPTIONS, PushStore, PushStoreError, ServerNotifier, claimNotifiedKey, claimThenDispatch,
  drainServerNotifiesForTests, pushPayloadFor, pushSubscriptionId, sendPushEvent, webhookPayloadFor,
} from "./push.ts";
import { pushEventUrl, pushEventActions, type PushEvent } from "../shared/push.ts";

// A real uncompressed P-256 point: stored subscriptions are re-validated on read.
const P256DH = createECDH("prime256v1").generateKeys().toString("base64url");
const AUTH = Buffer.alloc(16, 2).toString("base64url");
const offCurveP256dh = () => Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");

const event = (over: Partial<PushEvent> = {}): PushEvent => ({
  id: "ask-7", kind: "needs-you", projectId: "proj-1", graph: "g", node: "a", itemId: "ask-7",
  title: "Question", body: "  should I continue with sk-live-secret-12345?  ",
  url: pushEventUrl({ projectId: "proj-1", graph: "g", node: "a", itemId: "ask-7" }),
  at: "2026-01-01T00:00:00.000Z", ...over,
});

describe("webhookPayloadFor", () => {
  it("maps kinds to the existing webhook event values plus additive fields, redacting/clipping text via send", async () => {
    expect(webhookPayloadFor(event())).toMatchObject({
      event: "needs-you", graph: "g", node: "a", id: "ask-7", projectId: "proj-1", itemId: "ask-7",
    });
    expect(webhookPayloadFor(event()).url).toContain("graph=g");
    expect(webhookPayloadFor(event({ kind: "failed" })).event).toBe("node-failed");
    const finished = webhookPayloadFor(event({ kind: "finished", node: undefined, itemId: undefined }));
    expect(finished.event).toBe("graph-finished");
    expect(finished).not.toHaveProperty("itemId");
  });

  it("deep link and ≤2-option actions", () => {
    expect(pushEventUrl({ projectId: "p", graph: "g" })).toBe("/?project=p&graph=g");
    expect(pushEventActions(["yes", "no"])).toEqual([{ id: "yes", label: "yes" }, { id: "no", label: "no" }]);
    expect(pushEventActions([{ id: "a", label: "A" }])).toEqual([{ id: "a", label: "A" }]);
    expect(pushEventActions(["a", "b", "c"])).toBeUndefined();
    expect(pushEventActions(undefined)).toBeUndefined();
  });
});

describe("ServerNotifier", () => {
  it("fan-out isolation: a throwing webhook still runs extra legs, and vice versa", async () => {
    const leg = vi.fn(async () => {});
    const failingFetch = vi.fn(async () => { throw new Error("down"); });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const n1 = new ServerNotifier({ readWebhookUrl: async () => "https://ntf.sh/secret-topic", webhookFetch: failingFetch as never, legs: [leg] });
      await n1.notify(event());
      expect(leg).toHaveBeenCalledTimes(1);
      // The webhook URL (secret topic) is never logged.
      expect(warn.mock.calls.flat().join(" ")).not.toContain("secret-topic");

      const seen: string[] = [];
      const okFetch = vi.fn(async (_u: unknown, init?: RequestInit) => { seen.push(String(init?.body)); return new Response("ok"); });
      const n2 = new ServerNotifier({
        readWebhookUrl: async () => "https://ntf.sh/topic", webhookFetch: okFetch as never,
        legs: [async () => { throw new Error("push down"); }],
      });
      await n2.notify(event());
      expect(seen).toHaveLength(1);
      expect(JSON.parse(seen[0]!)).toMatchObject({ event: "needs-you", id: "ask-7" });
      expect(JSON.parse(seen[0]!).text).toContain("[redacted]");
      expect(JSON.parse(seen[0]!).text).not.toContain("sk-live-secret-12345");
    } finally { warn.mockRestore(); }
    await drainServerNotifiesForTests();
  });

  it("isolates a synchronously throwing leg too (no unhandled rejection)", async () => {
    const leg = vi.fn(async () => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const n = new ServerNotifier({ readWebhookUrl: async () => undefined, legs: [() => { throw new Error("sync boom"); }, leg] });
      await expect(n.notify(event())).resolves.toBeUndefined();
      expect(leg).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.flat().join(" ")).toContain("sync boom");
    } finally { warn.mockRestore(); }
    await drainServerNotifiesForTests();
  });

  it("no webhook URL = webhook leg is a no-op, extra legs still fire", async () => {
    const leg = vi.fn(async () => {});
    const n = new ServerNotifier({ readWebhookUrl: async () => undefined, legs: [leg] });
    await n.notify(event());
    expect(leg).toHaveBeenCalledTimes(1);
    await drainServerNotifiesForTests();
  });
});

describe("claimNotifiedKey", () => {
  it("claim-before-dispatch: first claim wins, replays are refused", () => {
    const keys: Record<string, string> = {};
    expect(claimNotifiedKey(keys, "ask-7", "2026-01-01T00:00:00.000Z")).toBe(true);
    expect(claimNotifiedKey(keys, "ask-7", "2026-01-01T00:01:00.000Z")).toBe(false);
    expect(keys["ask-7"]).toBe("2026-01-01T00:00:00.000Z");
    expect(claimNotifiedKey(keys, "ask-8", "2026-01-01T00:02:00.000Z")).toBe(true);
  });

  it("claimThenDispatch: a failed claim commit never dispatches", async () => {
    const dispatch = vi.fn(async () => {});
    expect(await claimThenDispatch(async () => { throw new Error("commit failed"); }, dispatch)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await claimThenDispatch(async () => false, dispatch)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await claimThenDispatch(async () => true, dispatch)).toBe(true);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });
});

describe("PushStore (design _11 PR3)", () => {
  const sub = (endpoint = "https://push.example.com/abc") => ({ endpoint, keys: { p256dh: P256DH, auth: AUTH } });
  const tempStore = async () => {
    const dir = await mkdtemp(join(tmpdir(), "gv-push-"));
    return { dir, path: join(dir, "push.json"), store: new PushStore(join(dir, "push.json")) };
  };

  it("round-trips, upserts by endpoint, removes, and writes 0600 in a 0700 dir", async () => {
    const { dir, path, store } = await tempStore();
    expect(await store.status()).toEqual({ configured: false, devices: 0 });
    expect(await store.add(sub())).toBe(1);
    expect(await store.add(sub())).toBe(1); // idempotent upsert
    const vapid = await store.vapid();
    expect(vapid.publicKey).toBeTruthy();
    expect(vapid.privateKey).toBeTruthy();
    const ino = (await stat(path)).ino;
    expect((await store.vapid()).publicKey).toBe(vapid.publicKey); // generated once
    expect((await stat(path)).ino).toBe(ino); // and not rewritten on later reads
    expect(await store.status()).toEqual({ configured: true, devices: 1 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await store.remove(sub().endpoint)).toBe(0);
  });

  it("applies a changed VAPID subject without regenerating keys", async () => {
    const { store } = await tempStore();
    try {
      vi.stubEnv("GRAPHVIEW_VAPID_SUBJECT", "mailto:first@localhost");
      const first = await store.vapid();
      expect(first.subject).toBe("mailto:first@localhost");
      vi.stubEnv("GRAPHVIEW_VAPID_SUBJECT", "mailto:second@localhost");
      const second = await store.vapid();
      expect(second.subject).toBe("mailto:second@localhost");
      expect(second.publicKey).toBe(first.publicKey);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("never persists an empty VAPID subject: an empty env keeps the same key pair on the next read", async () => {
    const { path, store } = await tempStore();
    try {
      vi.stubEnv("GRAPHVIEW_VAPID_SUBJECT", "");
      const first = await store.vapid();
      expect(first.subject).toBe(DEFAULT_VAPID_SUBJECT);
      expect(JSON.parse(await readFile(path, "utf8")).vapid.subject).toBe(DEFAULT_VAPID_SUBJECT);
      const second = await store.vapid();
      expect(second.publicKey).toBe(first.publicKey);
      expect(second.privateKey).toBe(first.privateKey);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("repairs a stored empty subject without regenerating the key pair", async () => {
    const { path, store } = await tempStore();
    const first = await store.vapid();
    const raw = JSON.parse(await readFile(path, "utf8"));
    raw.vapid.subject = "";
    await writeFile(path, JSON.stringify(raw));
    const second = await store.vapid();
    expect(second.subject).toBe(DEFAULT_VAPID_SUBJECT);
    expect(second.publicKey).toBe(first.publicKey);
    expect(second.privateKey).toBe(first.privateKey);
  });

  it("caps subscriptions", async () => {
    const { store } = await tempStore();
    for (let i = 0; i < MAX_PUSH_SUBSCRIPTIONS; i++) await store.add(sub(`https://push.example.com/${i}`));
    await expect(store.add(sub("https://push.example.com/over"))).rejects.toBeInstanceOf(PushStoreError);
  });

  it("drops invalid stored entries on read (off-curve keys, private endpoint, wrong id, bad VAPID)", async () => {
    const { path, store } = await tempStore();
    await store.add(sub("https://push.example.com/ok"));
    const raw = JSON.parse(await readFile(path, "utf8"));
    const good = raw.subscriptions[0];
    const extra = (endpoint: string, keys = good.keys) => ({
      ...good, endpoint, id: pushSubscriptionId(endpoint), keys,
    });
    raw.subscriptions.push(
      extra("https://push.example.com/off-curve", { p256dh: offCurveP256dh(), auth: AUTH }),
      extra("https://localhost/private"),
      { ...extra("https://push.example.com/wrong-id"), id: "deadbeef" },
    );
    raw.vapid = { publicKey: "bad", privateKey: "bad", subject: "mailto:x@localhost" };
    await writeFile(path, JSON.stringify(raw));
    expect(await store.status()).toEqual({ configured: false, devices: 1 });
  });

  it("recovers from a corrupt file instead of throwing", async () => {
    const { path } = await tempStore();
    await writeFile(path, "{not json");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const store = new PushStore(path);
      expect(await store.status()).toEqual({ configured: false, devices: 0 });
      await store.add(sub());
      expect((await store.status()).devices).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("sendPushEvent (design _11 PR3)", () => {
  const sub = (endpoint: string) => ({ endpoint, keys: { p256dh: P256DH, auth: AUTH } });
  const withStore = async () => {
    const store = new PushStore(join(await mkdtemp(join(tmpdir(), "gv-push-")), "push.json"));
    await store.vapid();
    return store;
  };

  it("payload is event content only (clipped, no endpoint or keys)", () => {
    const p = pushPayloadFor(event({ body: `x${"y".repeat(400)}`, actions: [{ id: "yes", label: "Yes" }] }));
    expect(p.body).toHaveLength(200);
    expect(p).toMatchObject({ id: "ask-7", kind: "needs-you", actions: [{ id: "yes", label: "Yes" }] });
    expect(JSON.stringify(p)).not.toContain("endpoint");
  });

  it("prunes a subscription on 410 and still sends to the rest", async () => {
    const store = await withStore();
    await store.add(sub("https://push.example.com/gone"));
    await store.add(sub("https://push.example.com/ok"));
    const sent: string[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const result = await sendPushEvent(event(), {
        store,
        send: async (s) => {
          if (s.endpoint.endsWith("gone")) throw Object.assign(new Error("gone"), { statusCode: 410 });
          sent.push(s.endpoint);
        },
      });
      expect(result).toEqual({ sent: 1, pruned: 1, failed: 0 });
      expect(sent).toEqual(["https://push.example.com/ok"]);
      expect((await store.status()).devices).toBe(1);
    } finally {
      warn.mockRestore();
    }
  });

  it("retries 5xx with the configured delays, then drops; logs id and status only", async () => {
    const store = await withStore();
    await store.add(sub("https://push.example.com/flaky"));
    const sleeps: number[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let calls = 0;
      const result = await sendPushEvent(event(), {
        store,
        send: async () => { calls++; throw Object.assign(new Error("boom"), { statusCode: 503 }); },
        sleep: async (ms) => { sleeps.push(ms); },
        retryDelaysMs: [5, 30],
      });
      expect(result).toEqual({ sent: 0, pruned: 0, failed: 1 });
      expect(calls).toBe(3);
      expect(sleeps).toEqual([5, 30]);
      const logged = warn.mock.calls.flat().join(" ");
      expect(logged).toContain("HTTP 503");
      expect(logged).not.toContain("push.example.com");
    } finally {
      warn.mockRestore();
    }
  });

  it("passes a bounded timeout and retries a timed-out send as transient", async () => {
    const store = await withStore();
    await store.add(sub("https://push.example.com/slow"));
    const seenTimeouts: number[] = [];
    let calls = 0;
    const result = await sendPushEvent(event(), {
      store,
      timeoutMs: 1234,
      send: async (_s, _p, options) => {
        seenTimeouts.push(options.timeout);
        if (++calls === 1) throw new Error("Socket timeout");
      },
      sleep: async () => {},
      retryDelaysMs: [5],
    });
    expect(seenTimeouts).toEqual([1234, 1234]);
    expect(result).toEqual({ sent: 1, pruned: 0, failed: 0 });
  });

  it("uses the configured VAPID subject at send time", async () => {
    const store = await withStore();
    await store.add(sub("https://push.example.com/ok"));
    const subjects: string[] = [];
    try {
      vi.stubEnv("GRAPHVIEW_VAPID_SUBJECT", "mailto:changed@localhost");
      await sendPushEvent(event(), { store, send: async (_s, _p, options) => { subjects.push(options.vapidDetails.subject); } });
    } finally {
      vi.unstubAllEnvs();
    }
    expect(subjects).toEqual(["mailto:changed@localhost"]);
  });

  it("is a no-op without subscriptions or VAPID keys", async () => {
    const store = new PushStore(join(await mkdtemp(join(tmpdir(), "gv-push-")), "push.json"));
    const send = vi.fn(async () => {});
    expect(await sendPushEvent(event(), { store, send })).toEqual({ sent: 0, pruned: 0, failed: 0 });
    expect(send).not.toHaveBeenCalled();
  });
});
