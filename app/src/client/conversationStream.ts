// Pure reducer for the conversation SSE stream: sequence tracking, gap detection and transcript updates.
// Kept out of the React hook so the protocol rules are unit-tested without a DOM.
import type { ArchItem, StreamEvent } from "../shared/arch.ts";

export interface ConversationStreamState {
  items: ArchItem[];
  busy: boolean;
  /** Epoch of the snapshot the state came from; null until one arrives. */
  epoch: string | null;
  /** Highest sequence number applied (-1 before the first snapshot). */
  lastSeq: number;
  /** A sequence hole was seen: the caller should reconnect and resync from a snapshot. */
  stale: boolean;
}

export const initialConversationStreamState = (): ConversationStreamState => ({
  items: [], busy: false, epoch: null, lastSeq: -1, stale: false,
});

function upsert(items: ArchItem[], item: ArchItem): ArchItem[] {
  const i = items.findIndex((p) => p.id === item.id);
  return i < 0 ? [...items, item] : items.map((p) => (p.id === item.id ? item : p));
}

export function applyStreamEvent(state: ConversationStreamState, ev: StreamEvent): ConversationStreamState {
  if (ev.type === "snapshot") {
    return { items: ev.items, busy: ev.busy, epoch: ev.epoch, lastSeq: ev.seq, stale: false };
  }
  if (ev.type === "reset") {
    // The sequence was invalidated. Keep what is on screen until the snapshot that follows replaces it.
    return { ...state, epoch: null, lastSeq: -1, stale: false };
  }
  if (ev.seq <= state.lastSeq) return state; // duplicate or replayed frame
  // A coalesced frame represents [fromSeq, seq] as one lossless payload: no hole if it starts at the next seq.
  const first = ev.fromSeq ?? ev.seq;
  const gap = first > state.lastSeq + 1;
  let items = state.items;
  let busy = state.busy;
  switch (ev.type) {
    case "item": items = upsert(items, ev.item); break;
    case "delta": items = items.map((p) => (p.id === ev.id && p.kind === "ai" ? { ...p, text: p.text + ev.text } : p)); break;
    case "remove": items = items.filter((p) => p.id !== ev.id); break;
    case "busy": busy = ev.busy; break;
  }
  return { ...state, items, busy, lastSeq: ev.seq, stale: state.stale || gap };
}
