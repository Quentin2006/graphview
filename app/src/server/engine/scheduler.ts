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
  /** Graphs waiting for a lease, oldest first: the head is served before anyone else. */
  readonly #waiters: string[] = [];
  /** Graphs whose current pass was denied by the global cap (so they keep their place in the queue). */
  readonly #passBlocked = new Set<string>();

  registerGraph(projectId: string, graph: string, wake: () => void): () => void {
    const id = `${projectId}\0${graph}`;
    this.#wakers.set(id, wake);
    return () => { if (this.#wakers.get(id) === wake) this.#wakers.delete(id); };
  }

  tryAcquire(key: LeaseKey, limits: SchedulerLimits): boolean {
    const id = keyOf(key);
    if (this.#leases.has(id)) return true;
    const graphId = graphOf(key);
    // Fair FIFO: a graph takes a new lease only when it is at the head of the queue, so a
    // busy graph cannot re-acquire in a microtask before a woken graph's wake runs.
    if (this.#waiters.length && this.#waiters[0] !== graphId) {
      this.#enqueue(graphId);
      return false;
    }
    const graphLeases = [...this.#leases.values()].filter((lease) => graphOf(lease) === graphId).length;
    // A graph at its own cap cannot use a slot: it does not queue (it would block everyone else).
    if (graphLeases >= limits.parallelCap) return false;
    if (this.#leases.size >= limits.globalParallelCap) {
      this.#enqueue(graphId);
      this.#passBlocked.add(graphId);
      return false;
    }
    this.#leases.set(id, key);
    if (this.#waiters[0] === graphId) {
      this.#waiters.shift();
      // Hand the turn on at once: the new head must not sleep while a slot is still free.
      if (this.#waiters.length && this.#leases.size < limits.globalParallelCap) this.#wakeGraphWaiters();
    }
    return true;
  }

  /** End of a graph's admission pass: a woken graph with nothing to admit yields its turn. */
  endPass(projectId: string, graph: string): void {
    const graphId = `${projectId}\0${graph}`;
    if (this.#waiters[0] === graphId && !this.#passBlocked.has(graphId)) {
      this.#waiters.shift();
      this.#wakeGraphWaiters();
    }
    this.#passBlocked.delete(graphId);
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
    let queued = false;
    for (let i = this.#waiters.length - 1; i >= 0; i--) if (this.#waiters[i] === id) { this.#waiters.splice(i, 1); queued = true; }
    this.#passBlocked.delete(id);
    // A graph that leaves the queue must hand its turn on, even when it held no lease:
    // otherwise a paused graph at the head would block every graph behind it.
    if (released || queued) this.#wakeGraphWaiters();
  }

  prime(projectId: string, graph: string, running: Array<{ nodeId: string; seq: number; resumeAt?: string | null }>): void {
    const graphId = `${projectId}\0${graph}`;
    // Parked nodes (a future resumeAt: quota cooldown or transient resume) hold no slot: the
    // local slot math excludes them, so a lease here would starve other graphs while they wait.
    const now = Date.now();
    const active = running.filter((r) => !(r.resumeAt && Date.parse(r.resumeAt) > now));
    const live = new Set(active.map((r) => keyOf({ projectId, graph, ...r })));
    let released = false;
    for (const [id, key] of this.#leases) if (graphOf(key) === graphId && !live.has(id)) released = this.#leases.delete(id) || released;
    for (const rec of active) {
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

  #enqueue(graphId: string): void {
    if (!this.#waiters.includes(graphId)) this.#waiters.push(graphId);
  }

  #wakeGraphWaiters(): void {
    while (this.#waiters.length && !this.#wakers.has(this.#waiters[0]!)) this.#waiters.shift();
    // Under contention only the head is woken (fair FIFO); with nobody waiting, wake every
    // registered graph as before so a release still pokes graphs that have not asked yet.
    const targets = this.#waiters.length ? [this.#waiters[0]!] : [...this.#wakers.keys()];
    for (const id of targets) {
      const wake = this.#wakers.get(id);
      if (!wake || this.#wakeTimers.has(id)) continue;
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
