export const RETURN_DIGEST_GAP_MS = 30 * 60 * 1000;

/** Whether a prior browser activity timestamp is old enough to request a return digest. */
export function shouldShowReturnDigest(lastActive: number, now: number, gapMs = RETURN_DIGEST_GAP_MS): boolean {
  return Number.isFinite(lastActive) && lastActive > 0 && now - lastActive >= gapMs;
}

export function shouldRenderDigestBanner(eventCount: number, dismissed: boolean): boolean {
  return eventCount > 0 && !dismissed;
}
