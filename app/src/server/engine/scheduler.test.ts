import { describe, expect, it, vi } from "vitest";
import { GlobalScheduler } from "./scheduler.ts";

describe("GlobalScheduler", () => {
  it("enforces graph and server caps, with idempotent leases", () => {
    const scheduler = new GlobalScheduler();
    const key = (projectId: string, graph: string, nodeId: string, seq = 1) => ({ projectId, graph, nodeId, seq });
    expect(scheduler.tryAcquire(key("p1", "g1", "a"), 2, 2)).toBe(true);
    expect(scheduler.tryAcquire(key("p1", "g1", "a"), 2, 2)).toBe(true);
    expect(scheduler.tryAcquire(key("p1", "g1", "b"), 2, 2)).toBe(true);
    expect(scheduler.tryAcquire(key("p1", "g1", "c"), 3, 2)).toBe(false);
    expect(scheduler.tryAcquire(key("p1", "g2", "a"), 2, 2)).toBe(false);
    scheduler.release(key("p1", "g1", "a"));
    scheduler.release(key("p1", "g1", "a"));
    expect(scheduler.tryAcquire(key("p1", "g2", "a"), 2, 2)).toBe(true);
  });

  it("primes leases by sequence and wakes starved graphs after release", async () => {
    const scheduler = new GlobalScheduler();
    const wake = vi.fn();
    scheduler.register("p", "g2", wake);
    const key = { projectId: "p", graph: "g1", nodeId: "n", seq: 1 };
    scheduler.prime("p", "g1", [{ nodeId: "n", seq: 1 }]);
    scheduler.release({ ...key, seq: 0 });
    expect(scheduler.counts(4).running).toBe(1);
    scheduler.release(key);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(wake).toHaveBeenCalledOnce();
    expect(scheduler.counts(4).running).toBe(0);
  });

  it("reconciles stale leases and clears all leases", () => {
    const scheduler = new GlobalScheduler();
    scheduler.tryAcquire({ projectId: "p", graph: "g", nodeId: "n", seq: 1 }, 2, 4);
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 2 }]);
    expect(scheduler.counts(4).running).toBe(1);
    scheduler.clear();
    expect(scheduler.counts(4).running).toBe(0);
  });
});
