import { describe, expect, it, vi } from "vitest";
import { createSseSender, type SseMessage } from "./sse.ts";

/** A writer whose first call blocks until `release()` — a stalled client. */
function gatedWriter() {
  const written: SseMessage[] = [];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  let calls = 0;
  const write = vi.fn(async (m: SseMessage) => {
    calls += 1;
    if (calls === 1) await gate;
    written.push(m);
  });
  return { written, write, release: () => release() };
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createSseSender", () => {
  it("serializes writes and coalesces queued `state` events to the newest snapshot", async () => {
    const { written, write, release } = gatedWriter();
    const sender = createSseSender({ write });
    sender.send("action", "a1");
    sender.send("state", "s1");
    sender.send("state", "s2");
    sender.send("state", "s3");
    // The second write has not even started: writes are awaited, not fired.
    expect(write).toHaveBeenCalledTimes(1);
    expect(sender.pending).toBe(1);
    release();
    await tick(); await tick();
    expect(written).toEqual([
      { event: "action", data: "a1" },
      { event: "state", data: "s3" },
    ]);
  });

  it("overflows (closing) instead of buffering past the queued-events cap", async () => {
    const { written, write, release } = gatedWriter();
    const onError = vi.fn();
    const sender = createSseSender({ write, maxQueuedEvents: 2, onError });
    sender.send("action", "a1"); // in flight, blocked
    sender.send("action", "a2");
    sender.send("action", "a3");
    expect(sender.send("action", "a4")).toBe(false);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(sender.closed).toBe(true);
    expect(sender.pending).toBe(0);
    release();
    await tick(); await tick();
    expect(written).toEqual([{ event: "action", data: "a1" }]);
  });

  it("drops queued writes on close and heartbeats while a write is in flight", async () => {
    const { written, write, release } = gatedWriter();
    const sender = createSseSender({ write });
    sender.send("action", "a1");
    expect(sender.send("heartbeat", "t")).toBe(false);
    sender.send("action", "a2");
    sender.close();
    release();
    await tick(); await tick();
    expect(written).toEqual([{ event: "action", data: "a1" }]);
  });

  it("stops after a failed write and reports it once", async () => {
    const onError = vi.fn();
    const write = vi.fn(async () => { throw new Error("example.invalid: connection reset"); });
    const sender = createSseSender({ write, onError });
    sender.send("state", "s1");
    await tick(); await tick();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(sender.send("state", "s2")).toBe(false);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
