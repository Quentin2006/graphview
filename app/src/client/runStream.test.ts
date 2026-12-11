// Regression Q-182: an idle open graph must not look stale (and refetch its detail) while the
// server keeps heartbeating. The liveness clock has to count any frame, not only `state`.
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { subscribeRunStream } from "./runStream.ts";

type Listener = (e: Event) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  listeners = new Map<string, Listener[]>();
  closed = false;
  url: string;
  constructor(url: string) { this.url = url; FakeEventSource.instances.push(this); }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string, data?: unknown) {
    const event = { data: data === undefined ? undefined : JSON.stringify(data) } as MessageEvent;
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  close() { this.closed = true; }
  static latest(): FakeEventSource { return this.instances[this.instances.length - 1]!; }
}

let handlers: { refresh: Mock<() => void>; onState: Mock<(data: string) => void>; onStale: Mock<() => void> };

beforeEach(() => {
  vi.useFakeTimers();
  FakeEventSource.instances = [];
  vi.stubGlobal("EventSource", FakeEventSource);
  handlers = { refresh: vi.fn<() => void>(), onState: vi.fn<(data: string) => void>(), onStale: vi.fn<() => void>() };
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("subscribeRunStream", () => {
  it("keeps an idle stream live while heartbeats arrive", () => {
    subscribeRunStream("/run/stream", handlers);
    const es = FakeEventSource.latest();
    expect(handlers.refresh).toHaveBeenCalledTimes(1); // initial snapshot refresh

    for (let i = 0; i < 3; i++) { vi.advanceTimersByTime(15_000); es.emit("heartbeat", "t"); }
    vi.advanceTimersByTime(5_000);

    expect(handlers.onStale).not.toHaveBeenCalled();
    expect(handlers.refresh).toHaveBeenCalledTimes(1);
  });

  it("marks a truly silent stream stale and refreshes, then recovers on the next frame", () => {
    subscribeRunStream("/run/stream", handlers);
    const es = FakeEventSource.latest();

    vi.advanceTimersByTime(40_000);
    expect(handlers.onStale).toHaveBeenCalled();
    expect(handlers.refresh).toHaveBeenCalledTimes(2);

    es.emit("state", { status: "running" });
    expect(handlers.onState).toHaveBeenCalledWith(JSON.stringify({ status: "running" }));
    vi.advanceTimersByTime(10_000);
    expect(handlers.refresh).toHaveBeenCalledTimes(2);
  });

  it("closes the stream and stops checking when unsubscribed", () => {
    const stop = subscribeRunStream("/run/stream", handlers);
    const es = FakeEventSource.latest();
    stop();
    expect(es.closed).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(handlers.onStale).not.toHaveBeenCalled();
  });
});
