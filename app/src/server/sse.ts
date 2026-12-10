/**
 * Bounded, serialized SSE sender.
 *
 * `stream.writeSSE()` resolves only when the underlying writer accepts the
 * chunk, so awaiting it is the backpressure signal. Firing writes without
 * awaiting them queues one fully-serialized payload per event inside the
 * response stream for as long as a slow/stalled client takes to drain. This
 * sender instead:
 * - keeps exactly one write in flight (the next starts only after it resolves),
 * - coalesces losslessly while queued: `state` keeps the newest value, adjacent
 *   `delta`s of one item concatenate, a newer `item` supersedes a queued
 *   `item`/`delta` of the same id, `busy` keeps the latest, and `remove` is
 *   never dropped or crossed; `action` is never coalesced,
 * - drops heartbeats unless the queue is empty (the next tick re-sends one),
 * - caps queued events/bytes and reports overflow via `onError` so the caller
 *   closes the stream (the client reconnects and resyncs from the replay ring
 *   or a fresh snapshot) instead of buffering forever,
 * - drops everything queued on `close()`/write failure without starting new writes.
 */
export interface SseMessage { event: string; data: string; id?: string; retry?: number }
export interface SseSenderOptions {
  write: (message: SseMessage) => Promise<void>;
  /** Queued (not yet in-flight) event cap. Default 256. */
  maxQueuedEvents?: number;
  /** Queued payload cap, in UTF-16 code units ≈ bytes for JSON. Default 512 KiB. */
  maxQueuedBytes?: number;
  /** Reconnection delay (ms) sent once, on the first frame. */
  retry?: number;
  /** Abort (via onError) when one write has not resolved for this long. Dead peers are often only visible as a write that never settles. */
  stallMs?: number;
  /** Called once when the queue cap is exceeded or a write fails. */
  onError?: () => void;
}

const TRANSCRIPT_EVENTS = new Set(["item", "delta", "busy", "remove"]);

/** The item id a transcript frame is about; undefined for `busy` or unparseable data. */
function frameId(m: SseMessage): string | undefined {
  if (m.event === "busy") return undefined;
  try {
    const d = JSON.parse(m.data);
    return m.event === "item" ? (typeof d?.item?.id === "string" ? d.item.id : undefined) : (typeof d?.id === "string" ? d.id : undefined);
  } catch { return undefined; }
}

export function createSseSender({ write, maxQueuedEvents = 256, maxQueuedBytes = 512 * 1024, retry, stallMs, onError }: SseSenderOptions) {
  let closed = false;
  let pumping = false;
  let queuedBytes = 0;
  let retryPending = retry !== undefined;
  const queue: SseMessage[] = [];
  const sizeOf = (m: SseMessage) => m.event.length + m.data.length;

  const fail = () => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    queuedBytes = 0;
    onError?.();
  };

  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (!closed && queue.length > 0) {
        const message = queue.shift()!;
        queuedBytes -= sizeOf(message);
        const out = retryPending ? { ...message, retry } : message;
        retryPending = false;
        try { await writeWithStall(out); } catch { fail(); break; }
      }
    } finally { pumping = false; }
  };

  const writeWithStall = async (message: SseMessage) => {
    if (stallMs === undefined) return write(message);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stalled = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("sse write stalled")), stallMs);
    });
    try { return await Promise.race([write(message), stalled]); } finally { clearTimeout(timer); }
  };

  /** Replace one queued frame in place (order across ids is preserved) and keep the byte count honest. */
  const replace = (at: number, message: SseMessage) => {
    queuedBytes += sizeOf(message) - sizeOf(queue[at]!);
    queue[at] = message;
  };

  /** Merge into the trailing run of transcript frames. Returns true when the event was absorbed. */
  const coalesce = (message: SseMessage): boolean => {
    if (message.event === "state") {
      // Level-triggered: the newest publication wins, wherever the older one is queued.
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i]!.event === "state") { replace(i, message); return true; }
      }
      return false;
    }
    let start = queue.length;
    while (start > 0 && TRANSCRIPT_EVENTS.has(queue[start - 1]!.event)) start--;
    const id = frameId(message);
    if (message.event === "busy") {
      for (let i = queue.length - 1; i >= start; i--) {
        if (queue[i]!.event === "busy") { replace(i, message); return true; }
      }
      return false;
    }
    if (id === undefined) return false;
    if (message.event === "delta") {
      for (let i = queue.length - 1; i >= start; i--) {
        const m = queue[i]!;
        if (m.event === "remove" && frameId(m) === id) return false; // never cross a removal
        if (m.event === "item" && frameId(m) === id) return false; // a full item is not a delta base
        if (m.event === "delta" && frameId(m) === id) {
          const prev = JSON.parse(m.data);
          const next = JSON.parse(message.data);
          replace(i, { ...message, data: JSON.stringify({ ...next, text: String(prev.text ?? "") + String(next.text ?? "") }) });
          return true;
        }
      }
      return false;
    }
    if (message.event === "item") {
      // A newer item supersedes every queued item/delta of the same id since its last removal.
      let first = -1;
      for (let i = queue.length - 1; i >= start; i--) {
        const m = queue[i]!;
        if (m.event === "remove" && frameId(m) === id) break;
        if ((m.event === "item" || m.event === "delta") && frameId(m) === id) first = i;
      }
      if (first < 0) return false;
      for (let i = queue.length - 1; i >= first; i--) {
        const m = queue[i]!;
        if ((m.event === "item" || m.event === "delta") && frameId(m) === id) {
          queuedBytes -= sizeOf(m);
          queue.splice(i, 1);
        }
      }
      queue.splice(first, 0, message);
      queuedBytes += sizeOf(message);
      return true;
    }
    return false; // remove: never dropped and never coalesced
  };

  /** Enqueue an event. Returns false when dropped (closed, busy heartbeat, or overflow). */
  const send = (event: string, data: string, id?: string): boolean => {
    if (closed) return false;
    if (event === "heartbeat" && (pumping || queue.length > 0)) return false;
    const message: SseMessage = { event, data, ...(id !== undefined ? { id } : {}) };
    if (!coalesce(message)) {
      queue.push(message);
      queuedBytes += sizeOf(message);
    }
    if (queue.length > maxQueuedEvents || (queuedBytes > maxQueuedBytes && queue.length > 1)) { fail(); return false; }
    void pump();
    return true;
  };

  const close = () => { closed = true; queue.length = 0; queuedBytes = 0; };

  return {
    send,
    close,
    get closed() { return closed; },
    get pending() { return queue.length; },
  };
}
