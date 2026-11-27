// Live run state: durable in the engine's SQLite database, never written to graph.json.

export type NodeStatus = "waiting" | "running" | "done" | "needs-you" | "failed";
export type GraphStatus = "draft" | "running" | "paused" | "done" | "attention";

export interface LiveNode {
  status: NodeStatus;
  /** The node's Pi conversation, null before it starts. */
  conversationId: number | null;
  finishedAt?: string;
  summary?: string;
  /** Files the node's declared outputs resolved to, recorded at completion. */
  outputFiles?: string[];
  /** Why the node failed (check failure or invalid output). */
  failure?: string;
}

export type LiveInboxKind = "question" | "held" | "failed";

export interface LiveInboxItem {
  id: string;
  kind: LiveInboxKind;
  node: string;
  conversationId: number;
  /** The parked tool task to signal for question/held items; null for failures. */
  taskId: number | null;
  /** The question, the command or the failure text. */
  text: string;
  reason?: string;
  resolved?: boolean;
}

export interface LiveRunState {
  status: GraphStatus;
  nodes: Record<string, LiveNode>;
  inbox: LiveInboxItem[];
}
