// Run state: separate from the design. Nothing here is ever written to graph.json.

export type NodeStatus =
  | "waiting"
  | "running"
  | "done"
  | "needs-you"
  | "checkpoint"
  | "failed"
  | "stale";

export type GraphStatus = "draft" | "running" | "done" | "archived";

export interface ConvText {
  kind: "user" | "ai" | "sys" | "tool";
  text: string;
}
/** Architect's proposed graph (draft stage). */
export interface ConvProposal {
  kind: "proposal";
  title: string;
  lines: string[];
  inbox?: string;
  resolved?: boolean;
}
/** ask_user */
export interface ConvQuestion {
  kind: "question";
  text: string;
  options?: string[];
  inbox?: string;
  resolved?: boolean;
}
export interface ConvHeldCommand {
  kind: "held-command";
  command: string;
  reason: string;
  inbox?: string;
  resolved?: boolean;
}
export interface ConvCheckpointCard {
  kind: "checkpoint-card";
  files: string[];
  summary: string;
  check?: string;
  inbox?: string;
  resolved?: boolean;
}
export interface ConvFailCard {
  kind: "fail-card";
  text: string;
  inbox?: string;
  resolved?: boolean;
}
export interface ConvSpecIssue {
  kind: "spec-issue";
  text: string;
  options: string[];
  inbox?: string;
  resolved?: boolean;
}
export interface ConvGraphChange {
  kind: "graph-change";
  title: string;
  lines: string[];
  inbox?: string;
  resolved?: boolean;
}

export type ConvItem =
  | ConvText
  | ConvProposal
  | ConvQuestion
  | ConvHeldCommand
  | ConvCheckpointCard
  | ConvFailCard
  | ConvSpecIssue
  | ConvGraphChange;

export interface NodeRun {
  status: NodeStatus;
  /** ISO time, used to order "recently finished". */
  finishedAt?: string;
}

export interface RunState {
  graph: string;
  status: GraphStatus;
  branch: string;
  nodes: Record<string, NodeRun>;
  /** Architect conversation. */
  architect: ConvItem[];
  /** Per-node conversations, keyed by node id. */
  conversations: Record<string, ConvItem[]>;
}

// ---- live run state (phase 3): durable, in the engine's SQLite database ----

/** A node's live record. Checkpoint nodes are marked done for now; `checkpoint` keeps the flag. */
export interface LiveNode {
  status: NodeStatus;
  /** The node's Pi conversation, null before it starts. */
  conversationId: number | null;
  finishedAt?: string;
  summary?: string;
  outputFiles?: string[];
  /** Why the node failed (check output or contract violation). */
  failure?: string;
  checkpoint?: boolean;
  /** The node-branch commit held at a checkpoint, applied only on approval. */
  pendingCommit?: string;
  /** Set after an approved checkpoint, so it can still be sent back with notes. */
  checkpointApproved?: boolean;
  /** Why this node was marked stale (kept after it re-runs, for its panel). */
  staleReason?: string;
  /** Revert is deferred until the user answers a stale checkpoint's "Re-run?". */
  pendingRevert?: boolean;
  /** Node ids whose output changed or was skipped; used to un-stale safely on Skip. */
  staleCauses?: string[];
  /** Human note after a Skip: the old applied output was kept. */
  skipNote?: string;
}

export type LiveInboxKind = "question" | "held" | "spec-issue" | "failed" | "checkpoint" | "rerun";

export interface LiveInboxItem {
  id: string;
  kind: LiveInboxKind;
  node: string;
  conversationId: number;
  /** The parked tool task to signal for question/held items; null for failed/spec issues. */
  taskId: number | null;
  /** The question, the command, the issue, the failure text, the checkpoint summary or the re-run prompt. */
  text: string;
  /** Changed files shown on a checkpoint card. */
  files?: string[];
  reason?: string;
  resolved?: boolean;
}

export type LiveRunStatus = "running" | "paused" | "done" | "attention";

export interface LiveRunState {
  status: LiveRunStatus;
  branch: string;
  nodes: Record<string, LiveNode>;
  inbox: LiveInboxItem[];
}
