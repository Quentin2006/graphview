import { afterEach, describe, expect, it, vi } from "vitest";
import { GlobalScheduler } from "./scheduler.ts";
import { resetRunSettings, setRunSettings } from "./settings.ts";

const P = "proj";
const lease = (graph: string, nodeId: string, seq = 1) => ({ projectId: P, graph, nodeId, seq });
const tick = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => resetRunSettings());

describe("GlobalScheduler", () => {
  it("enforces the per-graph cap without starving another graph", () => {
    setRunSettings({ parallelCap: 2, globalParallelCap: 10 });
    const s = new GlobalScheduler();
    expect(s.tryAcquire(lease("a", "n1"))).toBe(true);
    expect(s.tryAcquire(lease("a", "n2"))).toBe(true);
    expect(s.tryAcquire(lease("a", "n3"))).toBe(false);
    expect(s.tryAcquire(lease("b", "n1"))).toBe(true);
  });

  it("enforces the global cap across graphs", () => {
    setRunSettings({ parallelCap: 10, globalParallelCap: 3 });
    const s = new GlobalScheduler();
    for (let i = 0; i < 3; i++) expect(s.tryAcquire(lease(`g${i}`, "n"))).toBe(true);
    expect(s.tryAcquire(lease("g3", "n"))).toBe(false);
    s.release(lease("g0", "n"));
    expect(s.tryAcquire(lease("g3", "n"))).toBe(true);
  });

  it("never exceeds the cap under many concurrent acquires", () => {
    setRunSettings({ parallelCap: 100, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    const results = Array.from({ length: 50 }, (_, i) => s.tryAcquire(lease(`g${i % 7}`, `n${i}`)));
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(s.counts().used).toBe(5);
  });

  it("is idempotent for acquire and release", () => {
    setRunSettings({ parallelCap: 5, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    expect(s.tryAcquire(lease("a", "n", 1))).toBe(true);
    expect(s.tryAcquire(lease("a", "n", 1))).toBe(true);
    expect(s.counts().used).toBe(1);
    s.release(lease("a", "n", 1));
    s.release(lease("a", "n", 1));
    expect(s.counts().used).toBe(0);
    expect(s.tryAcquire(lease("a", "n", 1))).toBe(true);
  });

  it("keys leases by seq so a stale release frees nothing", () => {
    setRunSettings({ parallelCap: 5, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    s.tryAcquire(lease("a", "n", 2));
    s.release(lease("a", "n", 1));
    expect(s.counts().used).toBe(1);
    s.release(lease("a", "n", 2));
    expect(s.counts().used).toBe(0);
  });

  it("wakes a graph once per burst on release", async () => {
    setRunSettings({ parallelCap: 5, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    const wake = vi.fn();
    s.onFree(P, "a", wake);
    s.tryAcquire(lease("a", "n1")); s.tryAcquire(lease("a", "n2"));
    s.release(lease("a", "n1")); s.release(lease("a", "n2"));
    await tick();
    expect(wake).toHaveBeenCalledTimes(1);
    s.release(lease("a", "n1")); // unknown key: no wake
    await tick();
    expect(wake).toHaveBeenCalledTimes(1);
  });

  it("primes a graph from its running records and drops stale leases", async () => {
    setRunSettings({ parallelCap: 5, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    const wake = vi.fn();
    s.onFree(P, "a", wake);
    s.tryAcquire(lease("a", "keep", 2));
    s.tryAcquire(lease("a", "gone", 1));
    s.prime(P, "a", [{ nodeId: "keep", seq: 2 }, { nodeId: "restored", seq: 3 }]);
    await tick();
    expect(wake).toHaveBeenCalledTimes(1);
    const keys = s.counts().graphs.find((g) => g.graph === "a")!.used;
    expect(keys).toBe(2);
    expect(s.tryAcquire(lease("a", "restored", 3))).toBe(true);
    expect(s.tryAcquire(lease("a", "gone", 1))).toBe(true); // the stale lease is gone
  });

  it("wakes every registered graph on a cap raise", async () => {
    setRunSettings({ parallelCap: 5, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    const a = vi.fn(); const b = vi.fn();
    s.onFree(P, "a", a); s.onFree(P, "b", b);
    s.wakeAll();
    await tick();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
  });

  it("swallows a throwing wake callback", async () => {
    setRunSettings({ parallelCap: 5, globalParallelCap: 5 });
    const s = new GlobalScheduler();
    const good = vi.fn();
    s.onFree(P, "a", () => { throw new Error("boom"); });
    s.onFree(P, "a", good);
    s.tryAcquire(lease("a", "n"));
    expect(() => s.release(lease("a", "n"))).not.toThrow();
    await tick();
    expect(good).toHaveBeenCalledTimes(1);
  });

  it("reports counts and follows a lowered cap", () => {
    setRunSettings({ parallelCap: 2, globalParallelCap: 10 });
    const s = new GlobalScheduler();
    s.tryAcquire(lease("a", "n1")); s.tryAcquire(lease("a", "n2")); s.tryAcquire(lease("b", "n1"));
    expect(s.counts()).toMatchObject({ used: 3, cap: 10 });
    expect(s.counts().graphs).toEqual(expect.arrayContaining([
      { projectId: P, graph: "a", used: 2, cap: 2 },
      { projectId: P, graph: "b", used: 1, cap: 2 },
    ]));
    setRunSettings({ parallelCap: 1, globalParallelCap: 1 });
    expect(s.tryAcquire(lease("c", "n1"))).toBe(false); // no preemption, but no new grant either
  });
});
