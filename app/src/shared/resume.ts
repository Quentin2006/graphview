export const RETURN_DIGEST_GAP_MS = 30 * 60 * 1000;

/** Whether a prior browser activity timestamp is old enough to request a return digest. */
export function shouldShowReturnDigest(lastActive: number, now: number, gapMs = RETURN_DIGEST_GAP_MS): boolean {
  return Number.isFinite(lastActive) && lastActive > 0 && now - lastActive >= gapMs;
}

export function shouldRenderDigestBanner(eventCount: number, dismissed: boolean): boolean {
  return eventCount > 0 && !dismissed;
}

export function persistDigestDismissal(key: string, write: (value: string) => void): void {
  write(key);
}

export type ReturnDigestTracker = { check(now: number, visible: boolean): void };

/** Keeps activity in memory, persists at most once per minute, and deduplicates StrictMode effect replay. */
export function createReturnDigestTracker(options: {
  readLastActive(): string | null;
  writeLastActive(value: string): void;
  isDismissed(key: string): boolean;
  request(since: string): Promise<void>;
  persistIntervalMs?: number;
}): ReturnDigestTracker {
  const persistIntervalMs = options.persistIntervalMs ?? 60_000;
  let lastActive = Number(options.readLastActive());
  let lastPersisted = lastActive;
  let requestedKey: string | null = null;

  const persist = (value: number) => {
    if (!Number.isFinite(lastPersisted) || value - lastPersisted >= persistIntervalMs) {
      options.writeLastActive(String(value));
      lastPersisted = value;
    }
  };

  return {
    check(now, visible) {
      if (!visible) {
        lastActive = now;
        persist(now);
        return;
      }
      const previous = lastActive;
      if (shouldShowReturnDigest(previous, now)) {
        const key = String(previous);
        if (requestedKey !== key && !options.isDismissed(key)) {
          requestedKey = key;
          void options.request(new Date(previous).toISOString());
        }
      }
      lastActive = now;
      persist(now);
    },
  };
}
