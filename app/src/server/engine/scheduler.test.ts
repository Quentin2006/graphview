import { describe, expect, it, vi } from "vitest";
import { GlobalScheduler } from "./scheduler.ts";

const limits = { globalParallelCap: 3, parallelCap: 2 };
const lease = (projectId: string, graph: string, nodeId: string, seq = 1) => ({ projectId, graph, nodeId, seq });

describe("GlobalScheduler", () => {
  it("enforces graph and server caps and treats acquire/release as idempotent", () => {
    const scheduler = new GlobalScheduler();
    const a1 = lease("p1", "a", "one");
    const a2 = lease("p1", "a", "two");
    const b1 = lease("p2", "b", "one");
    expect(scheduler.tryAcquire(a1, limits)).toBe(true);
    expect(scheduler.tryAcquire(a1, limits)).toBe(true);
    expect(scheduler.tryAcquire(a2, limits)).toBe(true);
    expect(scheduler.tryAcquire(lease("p1", "a", "three"), limits)).toBe(false);
    expect(scheduler.tryAcquire(b1, limits)).toBe(true);
    expect(scheduler.tryAcquire(lease("p3", "c", "one"), limits)).toBe(false);
    expect(scheduler.stats(3)).toEqual({ running: 3, globalParallelCap: 3, graphs: 2 });
    expect(scheduler.release(a1)).toBe(true);
    expect(scheduler.release(a1)).toBe(false);
  });

  it("primes running nodes and removes stale sequence leases", () => {
    const scheduler = new GlobalScheduler();
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 4 }]);
    expect(scheduler.stats(5).running).toBe(1);
    expect(scheduler.tryAcquire(lease("p", "g", "n", 4), limits)).toBe(true);
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 5 }]);
    expect(scheduler.stats(5).running).toBe(1);
    expect(scheduler.release(lease("p", "g", "n", 4))).toBe(false);
    expect(scheduler.stats(5).running).toBe(1);
  });

  it("wakes registered graphs after capacity is released", async () => {
    const scheduler = new GlobalScheduler();
    const wake = vi.fn();
    scheduler.registerGraph("p", "waiting", wake);
    const key = lease("p", "running", "n");
    scheduler.tryAcquire(key, limits);
    scheduler.release(key);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wake).toHaveBeenCalledOnce();
  });

  it("does not hold leases for parked nodes with a future resumeAt", () => {
    const scheduler = new GlobalScheduler();
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 1, resumeAt: new Date(Date.now() + 60_000).toISOString() }]);
    expect(scheduler.stats(5).running).toBe(0);
    // A due (or past) resume is active again.
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 2, resumeAt: new Date(Date.now() - 1).toISOString() }]);
    expect(scheduler.stats(5).running).toBe(1);
  });

  it("primes every graph before admitting after a restart", () => {
    const scheduler = new GlobalScheduler();
    scheduler.prime("p", "a", [{ nodeId: "n", seq: 1 }]);
    scheduler.prime("p", "b", [{ nodeId: "n", seq: 1 }]);
    expect(scheduler.stats(2).running).toBe(2);
    expect(scheduler.tryAcquire(lease("p", "c", "n"), { globalParallelCap: 2, parallelCap: 2 })).toBe(false);
  });

  it("serves waiting graphs in FIFO order so a busy graph cannot re-acquire first", async () => {
    const scheduler = new GlobalScheduler();
    const cap = { globalParallelCap: 1, parallelCap: 1 };
    const wakeB = vi.fn();
    scheduler.registerGraph("p", "b", wakeB);
    const a1 = lease("p", "a", "one");
    expect(scheduler.tryAcquire(a1, cap)).toBe(true);
    expect(scheduler.tryAcquire(lease("p", "b", "one"), cap)).toBe(false); // b queues
    scheduler.release(a1);
    // The busy graph tries again before b's wake timer runs: b is ahead, so a is denied.
    expect(scheduler.tryAcquire(lease("p", "a", "two"), cap)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wakeB).toHaveBeenCalledOnce();
    expect(scheduler.tryAcquire(lease("p", "b", "one"), cap)).toBe(true);
  });

  it("forgets a graph's waker once it is released, so wake-all cannot reopen it", () => {
    const scheduler = new GlobalScheduler();
    const wake = vi.fn();
    scheduler.registerGraph("p", "done", wake);
    scheduler.releaseGraph("p", "done");
    scheduler.wakeAll();
    expect(wake).not.toHaveBeenCalled();
  });

  it("hands the queue on when a queued graph with no leases is released", async () => {
    const scheduler = new GlobalScheduler();
    const cap = { globalParallelCap: 1, parallelCap: 1 };
    const wakeC = vi.fn();
    scheduler.registerGraph("p", "c", wakeC);
    const a = lease("p", "a", "one");
    expect(scheduler.tryAcquire(a, cap)).toBe(true);
    expect(scheduler.tryAcquire(lease("p", "b", "one"), cap)).toBe(false); // b queues
    expect(scheduler.tryAcquire(lease("p", "c", "one"), cap)).toBe(false); // c queues behind b
    // b is paused/stopped while it holds no lease and sits at the head: c must get the turn.
    scheduler.releaseGraph("p", "b");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wakeC).toHaveBeenCalledOnce();
  });

  it("wakes the next waiter when the head takes a lease and capacity remains", async () => {
    const scheduler = new GlobalScheduler();
    const cap = { globalParallelCap: 3, parallelCap: 3 };
    const wakeA = vi.fn();
    const wakeB = vi.fn();
    scheduler.registerGraph("p", "a", wakeA);
    scheduler.registerGraph("p", "b", wakeB);
    const fill = ["x1", "x2", "x3"].map((id) => lease("p", "x", id));
    for (const key of fill) expect(scheduler.tryAcquire(key, cap)).toBe(true);
    expect(scheduler.tryAcquire(lease("p", "a", "one"), cap)).toBe(false); // a queues at the head
    scheduler.endPass("p", "a");
    expect(scheduler.tryAcquire(lease("p", "b", "one"), cap)).toBe(false); // b queues behind a
    scheduler.endPass("p", "b");
    // Two slots free: only the head (a) is woken. a takes one lease and must hand the turn to b,
    // or b sleeps while a slot is still free (its own next tryAcquire just re-queues behind itself).
    scheduler.release(fill[0]!);
    scheduler.release(fill[1]!);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wakeA).toHaveBeenCalledOnce();
    expect(scheduler.tryAcquire(lease("p", "a", "one"), cap)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(wakeB).toHaveBeenCalledOnce();
    expect(scheduler.tryAcquire(lease("p", "b", "one"), cap)).toBe(true);
  });

  it("yields the queue when a woken graph has nothing to admit", () => {
    const scheduler = new GlobalScheduler();
    const cap = { globalParallelCap: 1, parallelCap: 1 };
    scheduler.registerGraph("p", "b", () => {});
    scheduler.registerGraph("p", "c", () => {});
    const a = lease("p", "a", "one");
    expect(scheduler.tryAcquire(a, cap)).toBe(true);
    expect(scheduler.tryAcquire(lease("p", "b", "one"), cap)).toBe(false);
    expect(scheduler.tryAcquire(lease("p", "c", "one"), cap)).toBe(false);
    scheduler.endPass("p", "b"); // b's blocked pass ends: it keeps its place
    scheduler.endPass("p", "c");
    scheduler.release(a);
    scheduler.endPass("p", "b"); // b is woken but admits nothing: c gets the turn
    expect(scheduler.tryAcquire(lease("p", "c", "one"), cap)).toBe(true);
  });
});
