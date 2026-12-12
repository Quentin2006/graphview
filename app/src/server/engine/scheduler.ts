/** In-process admission broker shared by all project engines on one server. */
export interface LeaseKey { projectId: string; graph: string; nodeId: string; seq: number }
export interface SchedulerNode { nodeId: string; seq: number }

const keyOf = (key: LeaseKey) => `${key.projectId}\0${key.graph}\0${key.nodeId}\0${key.seq}`;
const graphOf = (key: LeaseKey) => `${key.projectId}\0${key.graph}`;

export class GlobalScheduler {
  readonly #leases = new Map<string, LeaseKey>();
  readonly #wake = new Map<string, () => void>();
  readonly #timers = new Map<string, ReturnType<typeof setTimeout>>();

  register(projectId: string, graph: string, wake: () => void): () => void {
    const id = `${projectId}\0${graph}`;
    this.#wake.set(id, wake);
    return () => { if (this.#wake.get(id) === wake) this.#wake.delete(id); };
  }

  tryAcquire(key: LeaseKey, graphCap: number, globalCap: number): boolean {
    const id = keyOf(key);
    if (this.#leases.has(id)) return true;
    const group = graphOf(key);
    let graphCount = 0;
    for (const lease of this.#leases.values()) if (graphOf(lease) === group) graphCount++;
    if (graphCount >= graphCap || this.#leases.size >= globalCap) return false;
    this.#leases.set(id, key);
    return true;
  }

  release(key: LeaseKey): void {
    if (!this.#leases.delete(keyOf(key))) return;
    const candidates = [...this.#wake.entries()].filter(([id]) => id !== graphOf(key));
    candidates.push(...[...this.#wake.entries()].filter(([id]) => id === graphOf(key)));
    for (const [id, wake] of candidates) {
      if (this.#timers.has(id)) continue;
      const timer = setTimeout(() => {
        this.#timers.delete(id);
        try { wake(); } catch { /* scheduler wakes must not block lease release */ }
      }, 0);
      this.#timers.set(id, timer);
    }
  }

  prime(projectId: string, graph: string, running: readonly SchedulerNode[]): void {
    const group = `${projectId}\0${graph}`;
    const keep = new Set(running.map((node) => keyOf({ projectId, graph, nodeId: node.nodeId, seq: node.seq })));
    for (const [id, key] of this.#leases) if (graphOf(key) === group && !keep.has(id)) this.release(key);
    for (const node of running) {
      const key = { projectId, graph, nodeId: node.nodeId, seq: node.seq };
      this.#leases.set(keyOf(key), key);
    }
  }

  wakeAll(): void {
    for (const [id, wake] of this.#wake) {
      if (this.#timers.has(id)) continue;
      const timer = setTimeout(() => { this.#timers.delete(id); try { wake(); } catch { /* see release */ } }, 0);
      this.#timers.set(id, timer);
    }
  }

  clear(): void {
    for (const key of [...this.#leases.values()]) this.release(key);
  }

  counts(cap: number): { running: number; cap: number } { return { running: this.#leases.size, cap }; }
}
