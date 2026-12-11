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
});
