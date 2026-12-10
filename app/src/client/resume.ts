import type { LiveNode } from "../shared/runstate.ts";

/** Seconds left until an ISO due time; never negative. Invalid times count as "now". */
export function resumeSecondsLeft(resumeAt: string, now: number): number {
  const due = Date.parse(resumeAt);
  if (!Number.isFinite(due)) return 0;
  return Math.max(0, Math.ceil((due - now) / 1000));
}

/** Countdown text for a pending automatic resume (also used inside the notice). */
export function resumeCountdown(resumeAt: string, now: number): string {
  const left = resumeSecondsLeft(resumeAt, now);
  return left === 0 ? "Resuming now…" : `Resuming the same conversation in ${left}s`;
}

/** Active provider cooldowns as "(provider) cooling down, Ns left" lines, soonest first. */
export function providerCooldownLines(cooldowns: Record<string, string> | undefined, now: number): string[] {
  if (!cooldowns) return [];
  return Object.entries(cooldowns)
    .map(([provider, until]) => ({ provider, left: resumeSecondsLeft(until, now) }))
    .filter((c) => c.left > 0)
    .sort((a, b) => a.left - b.left)
    .map((c) => `${c.provider} cooling down — ${c.left}s left`);
}

/**
 * Notice shown while a running node waits to reconnect to the model. A quota-parked node
 * gets the cooldown state (provider, remaining time, park count) instead of the misleading
 * transient-resume counter, which quota parks never spend.
 */
export function resumeNotice(live: LiveNode, now: number, providerCooldowns?: Record<string, string>): string | null {
  if (live.quotaParked && live.resumeAt) {
    const left = resumeSecondsLeft(live.resumeAt, now);
    const provider = live.model ?? "Provider";
    const resumed = left === 0 ? "Resuming now…" : `Resuming in ${left}s`;
    return `Quota/rate limit: ${live.lastModelError ?? ""}. ${provider} cooling down. ${resumed} (parked ${live.quotaResumes ?? 0}×, no attempt spent).`;
  }
  if (!live.resumeAt) {
    // A waiting node blocked only by its provider's cooldown (no park of its own) still shows why.
    const until = live.model ? providerCooldowns?.[live.model] : undefined;
    if (until) {
      const left = resumeSecondsLeft(until, now);
      if (left > 0) return `${live.model} cooling down — this node can start in ${left}s.`;
    }
    return null;
  }
  const n = live.resumes ?? 0;
  const max = live.maxResumes ?? 0;
  return `Model call failed: ${live.lastModelError ?? ""}. ${resumeCountdown(live.resumeAt, now)} (try ${n}/${max}).`;
}

/** Labels for the failure card's retry buttons. */
export function retryLabels(resumable: boolean | undefined): { primary: string; secondary: string | null } {
  return resumable
    ? { primary: "Resume node", secondary: "Start fresh" }
    : { primary: "Retry node", secondary: null };
}

export const FRESH_RETRY_TITLE = "Discard this conversation and start the node in a new one; files on disk are kept";

/** Text shown under a failure when the last model error is known. */
export function lastModelErrorLine(error: string | undefined): string | null {
  return error ? `Last model error: ${error}` : null;
}
