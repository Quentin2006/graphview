import { describe, expect, it, vi } from "vitest";
import { GlobalScheduler } from "./scheduler.ts";

describe("GlobalScheduler", () => {
  it("enforces global and per-graph caps and releases admission to waiting graphs", () => {
    const scheduler = new GlobalScheduler();
    const wake = vi.fn();
    scheduler.register("p2", "g2", wake);
    const a = { projectId: "p1", graph: "g1", nodeId: "a", seq: 1 };
    const b = { projectId: "p2", graph: "g2", nodeId: "b", seq: 1 };
    expect(scheduler.tryAcquire(a, 0, 2, 1)).toBe(true);
    expect(scheduler.tryAcquire(a, 1, 2, 1)).toBe(true); // idempotent
    expect(scheduler.tryAcquire(b, 0, 2, 1)).toBe(false);
    scheduler.release(a);
    expect(wake).toHaveBeenCalledOnce();
    expect(scheduler.tryAcquire(b, 0, 2, 1)).toBe(true);
    expect(scheduler.counts()).toEqual({ running: 1, byProject: { p2: 1 } });
  });

  it("primes durable records, drops stale sequences, and forgets deleted graphs", () => {
    const scheduler = new GlobalScheduler();
    const wake = vi.fn();
    scheduler.register("p", "g", wake);
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 2 }]);
    expect(scheduler.counts().running).toBe(1);
    scheduler.prime("p", "g", [{ nodeId: "n", seq: 3 }]);
    expect(scheduler.counts().running).toBe(1);
    expect(wake).toHaveBeenCalledOnce();
    scheduler.forgetGraph("p", "g");
    expect(scheduler.counts().running).toBe(0);
  });
});
