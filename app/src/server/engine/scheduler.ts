// The global admission broker: one in-process lease table above every project's run engine.
// Per-graph durable tasks still own scheduling; this only decides whether a node may start now.
import { runSettings } from "./settings.ts";

/** A lease is one running node: unique per project, graph, node and attempt (seq). */
export interface LeaseKey {
  projectId: string;
  graph: string;
  nodeId: string;
  seq: number;
}

export interface AcquireRequest extends LeaseKey {
  /** Reserved for the warm-lane pool: a container lane may be served by a warm lane. */
  needsContainer?: boolean;
}

export interface SchedulerCounts {
  /** Live leases across every project. */
  used: number;
  /** The global cap in force right now. */
  cap: number;
  graphs: Array<{ projectId: string; graph: string; used: number; cap: number }>;
}

const keyOf = (k: LeaseKey): string => `${k.projectId}\u0000${k.graph}\u0000${k.nodeId}\u0000${k.seq}`;
const graphOf = (k: LeaseKey): string => `${k.projectId}\u0000${k.graph}`;

/**
 * Admission broker shared by every engine of one server. Caps are read live (runSettings()) at acquire
 * time, never cached. Leases are in-memory: after a restart each graph re-acquires them from the
 * persisted `running` records (prime), so nothing durable is added.
 */
export class GlobalScheduler {
  readonly #leases = new Map<string, LeaseKey>();
  readonly #wake = new Map<string, Set<() => void>>();
  readonly #pendingWake = new Set<string>();

  /** Non-blocking and idempotent for a key that already holds a lease. */
  tryAcquire(req: AcquireRequest): boolean {
    const key = keyOf(req);
    if (this.#leases.has(key)) return true;
    const { parallelCap, globalParallelCap } = runSettings();
    const graph = graphOf(req);
    let inGraph = 0;
    for (const lease of this.#leases.values()) if (graphOf(lease) === graph) inGraph++;
    if (inGraph >= parallelCap) return false;
    if (this.#leases.size >= globalParallelCap) return false;
    this.#leases.set(key, { projectId: req.projectId, graph: req.graph, nodeId: req.nodeId, seq: req.seq });
    return true;
  }

  /** Idempotent: an unknown or already released key is a no-op. Frees wake the graph's waiters. */
  release(req: LeaseKey): void {
    if (!this.#leases.delete(keyOf(req))) return;
    // The freed slot may belong to another graph: every waiter gets a chance, one wake each.
    this.#wakeAllGraphs();
  }

  /** Release every lease of one graph (pause, finish, delete). */
  releaseGraph(projectId: string, graph: string): void {
    const graphKey = `${projectId}\u0000${graph}`;
    let released = false;
    for (const [key, lease] of this.#leases) {
      if (graphOf(lease) !== graphKey) continue;
      this.#leases.delete(key);
      released = true;
    }
    if (released) this.#wakeAllGraphs();
  }

  /**
   * Re-derive one graph's leases from its persisted `running` records: keep/acquire those keys and drop
   * every other lease of the graph (a node that settled, failed or was superseded while we were down).
   */
  prime(projectId: string, graph: string, running: ReadonlyArray<{ nodeId: string; seq: number }>): void {
    const graphKey = `${projectId}\u0000${graph}`;
    const keep = new Set(running.map((r) => keyOf({ projectId, graph, nodeId: r.nodeId, seq: r.seq })));
    let released = false;
    for (const [key, lease] of this.#leases) {
      if (graphOf(lease) !== graphKey || keep.has(key)) continue;
      this.#leases.delete(key);
      released = true;
    }
    for (const r of running) {
      const key = keyOf({ projectId, graph, nodeId: r.nodeId, seq: r.seq });
      if (!this.#leases.has(key)) this.#leases.set(key, { projectId, graph, nodeId: r.nodeId, seq: r.seq });
    }
    if (released) this.#wakeAllGraphs();
  }

  /** Wake callbacks for one graph. Returns the unsubscribe. */
  onFree(projectId: string, graph: string, callback: () => void): () => void {
    const graphKey = `${projectId}\u0000${graph}`;
    let set = this.#wake.get(graphKey);
    if (!set) this.#wake.set(graphKey, (set = new Set()));
    set.add(callback);
    return () => {
      set!.delete(callback);
      if (!set!.size) this.#wake.delete(graphKey);
    };
  }

  /** A cap was raised: every graph with waiters gets a chance to admit more. */
  wakeAll(): void {
    this.#wakeAllGraphs();
  }

  /** Aggregate counts for GET /api/scheduler: no node ids, no paths. */
  counts(): SchedulerCounts {
    const { parallelCap, globalParallelCap } = runSettings();
    const graphs = new Map<string, { projectId: string; graph: string; used: number }>();
    for (const lease of this.#leases.values()) {
      const key = graphOf(lease);
      const entry = graphs.get(key) ?? { projectId: lease.projectId, graph: lease.graph, used: 0 };
      entry.used++;
      graphs.set(key, entry);
    }
    return {
      used: this.#leases.size,
      cap: globalParallelCap,
      graphs: [...graphs.values()].map((g) => ({ ...g, cap: parallelCap })),
    };
  }

  #wakeAllGraphs(): void {
    for (const graphKey of this.#wake.keys()) this.#scheduleWake(graphKey);
  }

  /** One wake per graph per turn: releases in a burst never poke a run repeatedly. */
  #scheduleWake(graphKey: string): void {
    if (this.#pendingWake.has(graphKey)) return;
    this.#pendingWake.add(graphKey);
    queueMicrotask(() => {
      this.#pendingWake.delete(graphKey);
      for (const callback of this.#wake.get(graphKey) ?? []) {
        try { callback(); } catch { /* a waiter's bug must never break a release */ }
      }
    });
  }
}
