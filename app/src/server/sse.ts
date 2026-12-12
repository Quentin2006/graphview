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
 *   `delta`s of one item concatenate, a newer `item` supersedes the trailing
 *   `item`/`delta` frames of the same id, `busy` keeps the latest, and `remove`
 *   is never dropped or crossed; `action` is never coalesced. A coalesced
 *   payload carries `fromSeq` (the first seq it represents) next to its `seq`
 *   (the last), so a client can tell a merge from a sequence hole,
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

/** The item id a transcript frame is about; undefined for `busy` or unparseable data. */
function frameId(m: SseMessage): string | undefined {
  if (m.event === "busy") return undefined;
  try {
    const d = JSON.parse(m.data);
    return m.event === "item" ? (typeof d?.item?.id === "string" ? d.item.id : undefined) : (typeof d?.id === "string" ? d.id : undefined);
  } catch { return undefined; }
}

/** The first seq a payload represents (`fromSeq` once merged), or undefined when it carries no seq. */
function firstSeq(m: SseMessage): number | undefined {
  try {
    const d = JSON.parse(m.data);
    const n = typeof d?.fromSeq === "number" ? d.fromSeq : d?.seq;
    return typeof n === "number" ? n : undefined;
  } catch { return undefined; }
}

/** Widen a payload's represented range to start at `from`; its `seq` stays the last event it covers. */
function withFromSeq(message: SseMessage, from: number): SseMessage {
  try {
    const d = JSON.parse(message.data);
    if (typeof d?.seq !== "number" || from >= d.seq) return message;
    return { ...message, data: JSON.stringify({ ...d, fromSeq: from }) };
  } catch { return message; }
}

export function createSseSender({ write, maxQueuedEvents = 256, maxQueuedBytes = 512 * 1024, retry, stallMs, onError }: SseSenderOptions) {
  let closed = false;
  let pumping = false;
  let queuedBytes = 0;
  let retryPending = retry !== undefined;
  const queue: SseMessage[] = [];
  const drainWaiters: Array<() => void> = [];
  const sizeOf = (m: SseMessage) => m.event.length + m.data.length;

  /** Resolve `drained()` waiters once the queue is empty (or the sender is closed). */
  const settleDrains = () => {
    if (!closed && queue.length > 0) return;
    for (const resolve of drainWaiters.splice(0)) resolve();
  };

  const fail = () => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    queuedBytes = 0;
    settleDrains();
    onError?.();
  };

  const pump = async () => {
    if (pumping) return;
    pumping = true;
    try {
      while (!closed && queue.length > 0) {
        const message = queue.shift()!;
        queuedBytes -= sizeOf(message);
        settleDrains();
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
    const last = queue[queue.length - 1];
    const id = frameId(message);
    // Only the trailing frame is merged: replacing an older one would move a newer seq ahead of
    // events queued between them, and the client would then drop those as duplicates.
    if (message.event === "busy") {
      if (last?.event !== "busy") return false;
      const from = firstSeq(last);
      replace(queue.length - 1, from === undefined ? message : withFromSeq(message, from));
      return true;
    }
    if (id === undefined || last === undefined) return false;
    if (message.event === "delta") {
      if (last.event !== "delta" || frameId(last) !== id) return false;
      const prev = JSON.parse(last.data);
      const next = JSON.parse(message.data);
      const from = firstSeq(last);
      const merged: SseMessage = { ...message, data: JSON.stringify({ ...next, text: String(prev.text ?? "") + String(next.text ?? "") }) };
      replace(queue.length - 1, from === undefined ? merged : withFromSeq(merged, from));
      return true;
    }
    if (message.event === "item") {
      // A newer item supersedes the trailing item/delta frames of the same id (never one before a removal).
      let from: number | undefined;
      while (queue.length > 0) {
        const m = queue[queue.length - 1]!;
        if ((m.event !== "item" && m.event !== "delta") || frameId(m) !== id) break;
        const f = firstSeq(m);
        if (f !== undefined) from = from === undefined ? f : Math.min(from, f);
        queuedBytes -= sizeOf(m);
        queue.pop();
      }
      if (from === undefined) return false;
      const kept = withFromSeq(message, from);
      queue.push(kept);
      queuedBytes += sizeOf(kept);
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

  const close = () => { closed = true; queue.length = 0; queuedBytes = 0; settleDrains(); };

  /** Resolves once the queued backlog has been written: the backpressure signal for a replay burst. */
  const drained = () => new Promise<void>((resolve) => {
    if (closed || queue.length === 0) resolve();
    else drainWaiters.push(resolve);
  });

  return {
    send,
    close,
    drained,
    get closed() { return closed; },
    get pending() { return queue.length; },
  };
}
