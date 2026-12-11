import type { Graph, NodeKind } from "./types.ts";
import type { ArchitectAction, GraphStatus, NodeStatus, NodeUsage, RunSegment } from "./runstate.ts";

export interface RunRecord {
  schema: 1; runId: string; graph: Graph; graphHash: string; startedAt: string | null; finishedAt: string | null;
  status: GraphStatus; approximate?: boolean; incomplete?: boolean;
  nodes: Record<string, { title: string; kind: NodeKind; status: NodeStatus; segments: RunSegment[]; usage?: NodeUsage; summary?: string; failure?: string; route?: string | null; outputFiles: string[]; conversationId?: number | null }>;
  usage?: NodeUsage; actions: ArchitectAction[];
}
export interface RunHistoryDoc { [key: string]: any; schema: 1; runs: RunRecord[] }
export const MAX_RUN_HISTORY = 20;
