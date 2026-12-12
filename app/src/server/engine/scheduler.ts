/** In-process admission broker shared by every project engine in one server. */
export interface LeaseKey { projectId: string; graph: string; nodeId: string; seq: number }
const idOf = (key: LeaseKey) => JSON.stringify([key.projectId, key.graph, key.nodeId, key.seq]);

export class GlobalScheduler {
  #leases = new Map<string, LeaseKey>();
  #wake = new Map<string, () => void>();

  register(projectId: string, graph: string, wake: () => void): void {
    this.#wake.set(JSON.stringify([projectId, graph]), wake);
  }

  tryAcquire(key: LeaseKey, graphRunning: number, graphCap: number, globalCap: number): boolean {
    const id = idOf(key);
    if (this.#leases.has(id)) return true;
    if (graphRunning >= graphCap || this.#leases.size >= globalCap) return false;
    this.#leases.set(id, key);
    return true;
  }

  release(key: LeaseKey): void {
    if (!this.#leases.delete(idOf(key))) return;
    this.wakeAll();
  }

  wakeAll(): void {
    for (const wake of this.#wake.values()) { try { wake(); } catch { /* a stopped engine is harmless */ } }
  }

  /** Rebuild one graph's leases from durable running records after startup or a schedule pass. */
  prime(projectId: string, graph: string, running: readonly { nodeId: string; seq: number }[]): void {
    const keep = new Set(running.map((r) => idOf({ projectId, graph, ...r })));
    for (const [id, key] of this.#leases) {
      if (key.projectId === projectId && key.graph === graph && !keep.has(id)) this.release(key);
    }
    for (const rec of running) {
      const key = { projectId, graph, ...rec };
      if (!this.#leases.has(idOf(key))) this.#leases.set(idOf(key), key);
    }
  }

  forgetGraph(projectId: string, graph: string): void {
    for (const key of [...this.#leases.values()]) if (key.projectId === projectId && key.graph === graph) this.release(key);
    this.#wake.delete(JSON.stringify([projectId, graph]));
  }

  counts(): { running: number; byProject: Record<string, number> } {
    const byProject: Record<string, number> = {};
    for (const key of this.#leases.values()) byProject[key.projectId] = (byProject[key.projectId] ?? 0) + 1;
    return { running: this.#leases.size, byProject };
  }
}
