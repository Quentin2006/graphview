/**
 * Bounded, serialized SSE sender.
 *
 * `stream.writeSSE()` resolves only when the underlying writer accepts the
 * chunk, so awaiting it is the backpressure signal. Firing writes without
 * awaiting them queues one fully-serialized payload per event inside the
 * response stream for as long as a slow/stalled client takes to drain — a
 * run stream emitting a full state snapshot per publication can grow server
 * memory without bound. This sender instead:
 * - keeps exactly one write in flight (the next starts only after it resolves),
 * - coalesces `state` events to the newest queued value (a snapshot superseded
 *   before it was ever sent is worthless to the client),
 * - drops heartbeats while a write is in flight (the next tick re-sends one),
 * - caps queued events/bytes and reports overflow via `onOverflow` so the
 *   caller closes the stream (the client reconnects and resyncs from a fresh
 *   snapshot) instead of buffering forever,
 * - drops everything queued on `close()`/write failure without starting new writes.
 */
export interface SseMessage { event: string; data: string }
export interface SseSenderOptions {
  write: (message: SseMessage) => Promise<void>;
  /** Queued (not yet in-flight) event cap. Default 256. */
  maxQueuedEvents?: number;
  /** Queued payload cap, in UTF-16 code units ≈ bytes for JSON. Default 4 MiB. */
  maxQueuedBytes?: number;
  /** Called once when the queue cap is exceeded or a write fails. */
  onError?: () => void;
}

export function createSseSender({ write, maxQueuedEvents = 256, maxQueuedBytes = 4 * 1024 * 1024, onError }: SseSenderOptions) {
  let closed = false;
  let pumping = false;
  let queuedBytes = 0;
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
        try { await write(message); } catch { fail(); break; }
      }
    } finally { pumping = false; }
  };

  /** Enqueue an event. Returns false when dropped (closed, busy heartbeat, or overflow). */
  const send = (event: string, data: string): boolean => {
    if (closed) return false;
    if (event === "heartbeat" && pumping) return false;
    const message = { event, data };
    if (event === "state") {
      const superseded = queue.findIndex((m) => m.event === "state");
      if (superseded >= 0) {
        queuedBytes -= sizeOf(queue[superseded]);
        queue[superseded] = message;
        queuedBytes += sizeOf(message);
        // A lone oversized snapshot still goes out; only a queue behind it is overflow.
        if (queuedBytes > maxQueuedBytes && queue.length > 1) { fail(); return false; }
        return true;
      }
    }
    queue.push(message);
    queuedBytes += sizeOf(message);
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
