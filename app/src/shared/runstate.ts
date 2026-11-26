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
