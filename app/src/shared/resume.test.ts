import { describe, expect, it } from "vitest";
import { createReturnDigestTracker, persistDigestDismissal, RETURN_DIGEST_GAP_MS, shouldRenderDigestBanner, shouldShowReturnDigest } from "./resume.ts";

describe("return digest trigger", () => {
  it("shows after 30 minutes away, but not before or without a saved activity time", () => {
    const now = 1_000_000_000;
    expect(shouldShowReturnDigest(now - RETURN_DIGEST_GAP_MS, now)).toBe(true);
    expect(shouldShowReturnDigest(now - RETURN_DIGEST_GAP_MS + 1, now)).toBe(false);
    expect(shouldShowReturnDigest(0, now)).toBe(false);
  });

  it("renders the banner only when there are digest events and it has not been dismissed", () => {
    expect(shouldRenderDigestBanner(1, false)).toBe(true);
    expect(shouldRenderDigestBanner(0, false)).toBe(false);
    expect(shouldRenderDigestBanner(1, true)).toBe(false);
  });

  it("keeps the return request across StrictMode effect replay and throttles activity writes", () => {
    const now = 2_000_000_000;
    const stored = String(now - RETURN_DIGEST_GAP_MS - 1);
    const writes: string[] = [];
    const requests: string[] = [];
    const tracker = createReturnDigestTracker({
      readLastActive: () => stored,
      writeLastActive: (value) => writes.push(value),
      isDismissed: () => false,
      request: async (since) => { requests.push(since); },
    });
    // The effect setup runs, cleans up, then sets up again under development StrictMode.
    tracker.check(now, true);
    tracker.check(now + 1, true);
    expect(requests).toEqual([new Date(Number(stored)).toISOString()]);
    expect(writes).toEqual([String(now)]);
    tracker.check(now + 10, true);
    expect(writes).toEqual([String(now)]);
    tracker.check(now + 60_000, true);
    expect(writes).toEqual([String(now), String(now + 60_000)]);
  });

  it("does not request a digest for a dismissed return window", () => {
    const previous = 1_000_000_000;
    let dismissedKey: string | null = null;
    persistDigestDismissal(String(previous), (key) => { dismissedKey = key; });
    let requested = false;
    const tracker = createReturnDigestTracker({
      readLastActive: () => String(previous),
      writeLastActive: () => {},
      isDismissed: (key) => key === dismissedKey,
      request: async () => { requested = true; },
    });
    tracker.check(previous + RETURN_DIGEST_GAP_MS, true);
    expect(dismissedKey).toBe(String(previous));
    expect(requested).toBe(false);
  });
});
