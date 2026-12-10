// Replay bookkeeping for the per-conversation stream hub: a bounded ring of sequenced events and the
// `Last-Event-ID` cursor. Pure so the eviction/replay rules are unit-tested without a harness.
import type { StreamEvent } from "../../shared/arch.ts";

export interface RingEntry { seq: number; event: StreamEvent; bytes: number }
export interface ReplayRing { entries: RingEntry[]; bytes: number }

export const createReplayRing = (): ReplayRing => ({ entries: [], bytes: 0 });

/** Append one event, evicting the oldest until the ring fits `maxEvents` / `maxBytes` (the newest always stays). */
export function appendToRing(ring: ReplayRing, event: StreamEvent, maxEvents: number, maxBytes: number): void {
  const bytes = JSON.stringify(event).length;
  ring.entries.push({ seq: event.seq, event, bytes });
  ring.bytes += bytes;
  while (ring.entries.length > 1 && (ring.entries.length > maxEvents || ring.bytes > maxBytes)) {
    ring.bytes -= ring.entries.shift()!.bytes;
  }
}

/** `<epoch>:<seq>` → its parts. The epoch is opaque (a UUID), so split on the LAST colon. */
export function parseLastEventId(value: string | null | undefined): { epoch: string; seq: number } | null {
  if (!value) return null;
  const at = value.lastIndexOf(":");
  if (at <= 0) return null;
  const raw = value.slice(at + 1);
  if (!/^\d+$/.test(raw)) return null;
  const seq = Number(raw);
  if (!Number.isSafeInteger(seq)) return null;
  return { epoch: value.slice(0, at), seq };
}

/**
 * The events after `lastSeq`, in order, or null when the ring cannot bridge the gap (evicted, or a
 * cursor from the future). The caller checks the epoch first and falls back to `reset` + `snapshot`.
 */
export function replayFrom(ring: ReplayRing, headSeq: number, lastSeq: number): StreamEvent[] | null {
  if (!Number.isSafeInteger(lastSeq) || lastSeq < 0 || lastSeq > headSeq) return null;
  if (lastSeq === headSeq) return [];
  const first = ring.entries[0];
  if (!first || first.seq > lastSeq + 1) return null;
  return ring.entries.filter((e) => e.seq > lastSeq).map((e) => e.event);
}
