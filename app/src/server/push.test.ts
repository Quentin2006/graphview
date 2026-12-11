// ServerNotifier (design _11 PR2): canonical-event → webhook payload mapping, leg isolation,
// and the notifiedKeys ledger claim. Web Push transport itself is PR3.
import { describe, expect, it, vi } from "vitest";
import { ServerNotifier, claimNotifiedKey, claimThenDispatch, drainServerNotifiesForTests, webhookPayloadFor } from "./push.ts";
import { pushEventUrl, pushEventActions, type PushEvent } from "../shared/push.ts";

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
