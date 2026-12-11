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

  it("coalesces queued transcript frames losslessly, keeping the seq range they represent", async () => {
    const { written, write, release } = gatedWriter();
    const sender = createSseSender({ write });
    const item = (id: string, text: string, seq: number, fromSeq?: number) => JSON.stringify({ type: "item", item: { id, kind: "ai", text }, seq, ...(fromSeq === undefined ? {} : { fromSeq }) });
    const delta = (id: string, text: string, seq: number, fromSeq?: number) => JSON.stringify({ type: "delta", id, text, seq, ...(fromSeq === undefined ? {} : { fromSeq }) });
    const busy = (value: boolean, seq: number, fromSeq?: number) => JSON.stringify({ type: "busy", busy: value, seq, ...(fromSeq === undefined ? {} : { fromSeq }) });
    const remove = (id: string, seq: number) => JSON.stringify({ type: "remove", id, seq });
    sender.send("item", item("a", "x", 1), "e:1"); // in flight (blocked)
    sender.send("delta", delta("a", "y", 2), "e:2");
    sender.send("delta", delta("a", "z", 3), "e:3");
    sender.send("busy", busy(true, 4), "e:4");
    sender.send("busy", busy(false, 5), "e:5");
    sender.send("remove", remove("b", 6), "e:6");
    sender.send("delta", delta("b", "q", 7), "e:7");
    release();
    await tick(); await tick();
    expect(written).toEqual([
      { event: "item", data: item("a", "x", 1), id: "e:1" },
      { event: "delta", data: delta("a", "yz", 3, 2), id: "e:3" },
      { event: "busy", data: busy(false, 5, 4), id: "e:5" },
      { event: "remove", data: remove("b", 6), id: "e:6" },
      { event: "delta", data: delta("b", "q", 7), id: "e:7" },
    ]);
  });

  it("a newer item supersedes the trailing item/delta frames of its id, never crossing a remove", async () => {
    const { written, write, release } = gatedWriter();
    const sender = createSseSender({ write });
    const item = (id: string, text: string, seq: number, fromSeq?: number) => JSON.stringify({ type: "item", item: { id, kind: "ai", text }, seq, ...(fromSeq === undefined ? {} : { fromSeq }) });
    const delta = (id: string, text: string, seq: number) => JSON.stringify({ type: "delta", id, text, seq });
    const remove = (id: string, seq: number) => JSON.stringify({ type: "remove", id, seq });
    sender.send("action", "a1"); // in flight (blocked)
    sender.send("delta", delta("x", "1", 2), "e:2");
    sender.send("item", item("x", "full", 3), "e:3");
    sender.send("remove", remove("x", 4), "e:4");
    sender.send("delta", delta("x", "2", 5), "e:5");
    release();
    await tick(); await tick();
    expect(written).toEqual([
      { event: "action", data: "a1" },
      { event: "item", data: item("x", "full", 3, 2), id: "e:3" },
      { event: "remove", data: remove("x", 4), id: "e:4" },
      { event: "delta", data: delta("x", "2", 5), id: "e:5" },
    ]);
  });

  it("never merges across an interleaved frame, which would reorder seqs", async () => {
    const { written, write, release } = gatedWriter();
    const sender = createSseSender({ write });
    const delta = (id: string, text: string, seq: number) => JSON.stringify({ type: "delta", id, text, seq });
    sender.send("action", "a1"); // in flight (blocked)
    sender.send("delta", delta("a", "1", 2), "e:2");
    sender.send("delta", delta("b", "2", 3), "e:3");
    sender.send("delta", delta("a", "3", 4), "e:4");
    release();
    await tick(); await tick();
    expect(written.map((m) => m.data)).toEqual(["a1", delta("a", "1", 2), delta("b", "2", 3), delta("a", "3", 4)]);
  });

  it("drained() resolves only once the queued backlog has been written", async () => {
    const { write, release } = gatedWriter();
    const sender = createSseSender({ write });
    sender.send("action", "a1"); // in flight, blocked
    sender.send("action", "a2");
    let drained = false;
    const wait = sender.drained().then(() => { drained = true; });
    await tick();
    expect(drained).toBe(false);
    release();
    await wait;
    expect(drained).toBe(true);
    await expect(sender.drained()).resolves.toBeUndefined(); // empty queue resolves immediately
  });

  it("sends the reconnection delay once, on the first frame", async () => {
    const written: SseMessage[] = [];
    const sender = createSseSender({ write: async (m) => { written.push(m); }, retry: 3000 });
    sender.send("delta", "{}", "e:1");
    sender.send("delta", "{}", "e:2");
    await tick(); await tick();
    expect(written.map((m) => m.retry)).toEqual([3000, undefined]);
  });
});
