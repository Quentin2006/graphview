import type { Graph, NodeKind } from "./types.ts";
import type { ArchitectAction, GraphStatus, NodeStatus, NodeUsage, RunSegment } from "./runstate.ts";
import { diffGraph, type GraphDiff } from "./graphdiff.ts";

export interface RunRecord {
  schema: 1; runId: string; graph: Graph; graphHash: string; startedAt: string | null; finishedAt: string | null;
  status: GraphStatus; approximate?: boolean; incomplete?: boolean;
  nodes: Record<string, { title: string; kind: NodeKind; status: NodeStatus; segments: RunSegment[]; usage?: NodeUsage; summary?: string; failure?: string; route?: string | null; outputFiles: string[]; conversationId?: number | null }>;
  usage?: NodeUsage; actions: ArchitectAction[];
}
export interface RunHistoryDoc { [key: string]: any; schema: 1; runs: RunRecord[] }
export const MAX_RUN_HISTORY = 20;

/** Newest-first, one record per run id, capped. The same record re-sealed replaces the old copy in place. */
export function upsertRunRecord(runs: RunRecord[] | undefined, record: RunRecord, max = MAX_RUN_HISTORY): RunRecord[] {
  return [record, ...(runs ?? []).filter((r) => r.runId !== record.runId)].slice(0, max);
}

/** Providers whose catalog cost must never be shown (subscription-billed; their cost.total is not a bill). */
const COST_SUPPRESSED_PROVIDERS = new Set(["openai-codex", "github-copilot"]);

/** Catalog cost the UI may show: subscription providers are filtered per model, never summed into a total. */
export function visibleCost(usage: NodeUsage | undefined): number {
  if (!usage?.known) return 0;
  const entries = Object.entries(usage.byModel ?? {});
  if (!entries.length) return Number.isFinite(usage.costTotal) ? usage.costTotal : 0;
  return entries.filter(([ref]) => !COST_SUPPRESSED_PROVIDERS.has(ref.split("/")[0]!))
    .reduce((sum, [, m]) => sum + (Number.isFinite(m.costTotal) ? m.costTotal : 0), 0);
}

/** Active milliseconds across a node's segments. Open or malformed segments count 0, never a negative duration. */
export function activeMs(segments: RunSegment[] | undefined): number {
  return (segments ?? []).reduce((sum, s) => {
    const start = Date.parse(s.startedAt);
    const end = Date.parse(s.endedAt ?? s.startedAt);
    return sum + (Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0);
  }, 0);
}

/** The highest attempt a node reached, from its segments (0 when it never ran). */
export function maxAttempt(segments: RunSegment[] | undefined): number {
  return (segments ?? []).reduce((max, s) => Math.max(max, s.attempt), 0);
}

export interface RunNodeDiff {
  id: string;
  title: string;
  added: boolean;
  removed: boolean;
  statusBefore?: NodeStatus;
  statusAfter?: NodeStatus;
  statusChanged: boolean;
  attemptDelta: number;
  activeMsDelta: number;
  tokensDelta: number;
  costDelta: number;
  routeBefore: string | null;
  routeAfter: string | null;
  routeChanged: boolean;
  outputFilesAdded: string[];
  outputFilesRemoved: string[];
  failureAppeared?: string;
  failureCleared?: boolean;
}

export interface RunTotals {
  /** Summed node segment time, milliseconds. */
  activeMs: number;
  /** Wall time between startedAt and finishedAt, milliseconds (0 when either is missing). */
  wallMs: number;
  tokens: number;
  cost: number;
}

export interface RunDiff {
  /** Graph-shape changes between the two recorded snapshots. */
  graph: GraphDiff;
  nodes: RunNodeDiff[];
  status: { before: GraphStatus; after: GraphStatus };
  totals: { before: RunTotals; after: RunTotals; delta: RunTotals };
}

const tokensOf = (runs: RunRecord): number => runs.usage?.totalTokens
  ?? Object.values(runs.nodes).reduce((sum, n) => sum + (n.usage?.totalTokens ?? 0), 0);

const costOf = (runs: RunRecord): number => runs.usage
  ? visibleCost(runs.usage)
  : Object.values(runs.nodes).reduce((sum, n) => sum + visibleCost(n.usage), 0);

function totalsOf(record: RunRecord): RunTotals {
  const start = record.startedAt ? Date.parse(record.startedAt) : NaN;
  const end = record.finishedAt ? Date.parse(record.finishedAt) : NaN;
  return {
    activeMs: Object.values(record.nodes).reduce((sum, n) => sum + activeMs(n.segments), 0),
    wallMs: Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : 0,
    tokens: tokensOf(record),
    cost: costOf(record),
  };
}

const routeOf = (route: string | null | undefined): string | null => route ?? null;

/** Pure run-vs-run diff: graph shape, per-node status/timing/tokens/cost/attempts/route/files/failure, totals. */
export function diffRuns(before: RunRecord, after: RunRecord): RunDiff {
  const ids = [...Object.keys(after.nodes), ...Object.keys(before.nodes).filter((id) => !(id in after.nodes))];
  const nodes = ids.map((id): RunNodeDiff => {
    const b = before.nodes[id];
    const a = after.nodes[id];
    const statusBefore = b?.status;
    const statusAfter = a?.status;
    const routeBefore = routeOf(b?.route);
    const routeAfter = routeOf(a?.route);
    const filesBefore = new Set(b?.outputFiles ?? []);
    const filesAfter = new Set(a?.outputFiles ?? []);
    return {
      id,
      title: a?.title ?? b?.title ?? id,
      added: !b,
      removed: !a,
      ...(statusBefore ? { statusBefore } : {}),
      ...(statusAfter ? { statusAfter } : {}),
      statusChanged: statusBefore !== statusAfter,
      attemptDelta: maxAttempt(a?.segments) - maxAttempt(b?.segments),
      activeMsDelta: activeMs(a?.segments) - activeMs(b?.segments),
      tokensDelta: (a?.usage?.totalTokens ?? 0) - (b?.usage?.totalTokens ?? 0),
      costDelta: visibleCost(a?.usage) - visibleCost(b?.usage),
      routeBefore,
      routeAfter,
      routeChanged: routeBefore !== routeAfter,
      outputFilesAdded: [...filesAfter].filter((f) => !filesBefore.has(f)),
      outputFilesRemoved: [...filesBefore].filter((f) => !filesAfter.has(f)),
      ...(a?.failure && a.failure !== b?.failure ? { failureAppeared: a.failure } : {}),
      ...(!a?.failure && b?.failure ? { failureCleared: true } : {}),
    };
  });
  const beforeTotals = totalsOf(before);
  const afterTotals = totalsOf(after);
  return {
    graph: diffGraph(before.graph, after.graph),
    nodes,
    status: { before: before.status, after: after.status },
    totals: {
      before: beforeTotals,
      after: afterTotals,
      delta: {
        activeMs: afterTotals.activeMs - beforeTotals.activeMs,
        wallMs: afterTotals.wallMs - beforeTotals.wallMs,
        tokens: afterTotals.tokens - beforeTotals.tokens,
        cost: afterTotals.cost - beforeTotals.cost,
      },
    },
  };
}
