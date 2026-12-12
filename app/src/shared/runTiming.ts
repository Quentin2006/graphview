// Wall-clock accounting for a node: time spent working (segments) vs time spent waiting
// (queued, paused, parked on a resume, held). Pure, so the client and the engine agree.

import type { LiveNode, RunSegment } from "./runstate.ts";

const at = (iso: string | undefined): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
};

/** Milliseconds of work across a node's segments, counting the open one up to `now`. */
export function activeSegmentMs(segments: readonly RunSegment[] | undefined, now: number): number {
  let total = 0;
  for (const s of segments ?? []) {
    const start = at(s.startedAt);
    if (start === null) continue;
    const end = at(s.endedAt) ?? now;
    total += Math.max(0, end - start);
  }
  return total;
}

/**
 * Active vs waiting time for a node that has started. Waiting is everything else between its
 * first start and its finish (or now): queued behind a cap, paused, parked on a resume, held.
 * Null when the node never started (old runs have no startedAt). `approximate` is true when the
 * segment cap dropped older segments, so the active part is a lower bound.
 */
export function nodeTiming(
  node: Pick<LiveNode, "startedAt" | "finishedAt" | "segments" | "segmentsTruncated">,
  now: number,
): { activeMs: number; waitingMs: number; approximate: boolean } | null {
  const start = at(node.startedAt);
  if (start === null) return null;
  const activeMs = activeSegmentMs(node.segments, now);
  const end = at(node.finishedAt) ?? now;
  const waitingMs = Math.max(0, end - start - activeMs);
  return { activeMs, waitingMs, approximate: node.segmentsTruncated === true };
}
