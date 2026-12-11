/** The server heartbeats an open run stream every 15s even when nothing changes. */
export const HEARTBEAT_MS = 15_000;
/** Silence means two missed heartbeats (plus a margin), not merely no state change. */
export const SILENCE_MS = HEARTBEAT_MS * 2 + 5_000;

export interface RunStreamHandlers {
  /** Reload the graph snapshot (used on subscribe and while the stream is stale). */
  refresh: () => void;
  /** A `state` frame arrived; `data` is the raw JSON payload. */
  onState: (data: string) => void;
  /** The stream is no longer delivering events. */
  onStale: () => void;
}

/**
 * Subscribe to a run's SSE stream. Any frame (state, heartbeat or action) proves the stream is
 * alive: counting only `state` marked an idle graph stale after 10s and refetched its detail on
 * every poll tick forever. Only real silence triggers the stale fallback.
 */
export function subscribeRunStream(url: string, handlers: RunStreamHandlers): () => void {
  const es = new EventSource(url);
  let lastEvent = Date.now();
  // Snapshot-after-subscribe: events may have fired between the graph snapshot fetch and this subscribe.
  handlers.refresh();
  const alive = () => { lastEvent = Date.now(); };
  es.addEventListener("state", (e) => {
    alive();
    handlers.onState((e as MessageEvent).data as string);
  });
  es.addEventListener("heartbeat", alive);
  es.addEventListener("action", alive);
  es.addEventListener("error", () => handlers.onStale());
  const silence = setInterval(() => {
    if (Date.now() - lastEvent > SILENCE_MS) { handlers.onStale(); handlers.refresh(); }
  }, 10_000);
  return () => { clearInterval(silence); es.close(); };
}
