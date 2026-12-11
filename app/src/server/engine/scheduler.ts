/** In-process admission broker shared by every project engine in this server. */
export interface LeaseKey {
  projectId: string;
  graph: string;
  nodeId: string;
  seq: number;
}

export interface SchedulerLimits {
  globalParallelCap: number;
  parallelCap: number;
}

const keyOf = (key: LeaseKey): string => `${key.projectId}\0${key.graph}\0${key.nodeId}\0${key.seq}`;
const graphOf = (key: LeaseKey): string => `${key.projectId}\0${key.graph}`;

/**
 * Leases only govern admission. Run documents remain the durable source of truth;
 * engines prime the broker from running records during reconciliation.
 */
export class GlobalScheduler {
  readonly #leases = new Map<string, LeaseKey>();
  readonly #wakers = new Map<string, () => void>();
  readonly #wakeTimers = new Map<string, ReturnType<typeof setTimeout>>();

  registerGraph(projectId: string, graph: string, wake: () => void): () => void {
    const id = `${projectId}\0${graph}`;
    this.#wakers.set(id, wake);
    return () => { if (this.#wakers.get(id) === wake) this.#wakers.delete(id); };
  }

  tryAcquire(key: LeaseKey, limits: SchedulerLimits): boolean {
    const id = keyOf(key);
    if (this.#leases.has(id)) return true;
    const graphLeases = [...this.#leases.values()].filter((lease) => graphOf(lease) === graphOf(key)).length;
    if (graphLeases >= limits.parallelCap) return false;
    if (this.#leases.size >= limits.globalParallelCap) return false;
    this.#leases.set(id, key);
    return true;
  }

  release(key: LeaseKey): boolean {
    if (!this.#leases.delete(keyOf(key))) return false;
    this.#wakeGraphWaiters();
    return true;
  }

  releaseGraph(projectId: string, graph: string): void {
    const id = `${projectId}\0${graph}`;
    let released = false;
    for (const [key, lease] of this.#leases) if (graphOf(lease) === id) released = this.#leases.delete(key) || released;
    const timer = this.#wakeTimers.get(id);
    if (timer) clearTimeout(timer);
    this.#wakeTimers.delete(id);
    this.#wakers.delete(id);
    if (released) this.#wakeGraphWaiters();
  }

  prime(projectId: string, graph: string, running: Array<{ nodeId: string; seq: number }>): void {
    const graphId = `${projectId}\0${graph}`;
    const live = new Set(running.map((r) => keyOf({ projectId, graph, ...r })));
    let released = false;
    for (const [id, key] of this.#leases) if (graphOf(key) === graphId && !live.has(id)) released = this.#leases.delete(id) || released;
    for (const rec of running) {
      const key = { projectId, graph, ...rec };
      this.#leases.set(keyOf(key), key);
    }
    if (released) this.#wakeGraphWaiters();
  }

  wakeAll(): void {
    for (const wake of this.#wakers.values()) this.#safeWake(wake);
  }

  stats(globalParallelCap: number): { running: number; globalParallelCap: number; graphs: number } {
    return {
      running: this.#leases.size,
      globalParallelCap,
      graphs: new Set([...this.#leases.values()].map(graphOf)).size,
    };
  }

  #wakeGraphWaiters(): void {
    for (const [id, wake] of this.#wakers) {
      if (this.#wakeTimers.has(id)) continue;
      const timer = setTimeout(() => {
        this.#wakeTimers.delete(id);
        this.#safeWake(wake);
      }, 0);
      timer.unref?.();
      this.#wakeTimers.set(id, timer);
    }
  }

  #safeWake(wake: () => void): void {
    try { wake(); } catch { /* a failing graph wake must not block other graphs */ }
  }
}
