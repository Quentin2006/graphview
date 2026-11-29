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

/** Notice shown while a running node waits to reconnect to the model. */
export function resumeNotice(live: LiveNode, now: number): string | null {
  if (!live.resumeAt) return null;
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
