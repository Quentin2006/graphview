// Live run state: durable in the engine's SQLite database, never written to graph.json.

import type { NodeKind } from "./types.ts";

export type NodeStatus = "waiting" | "running" | "done" | "failed";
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
  // Node-kind additions. All optional; old runs keep the original shape.
  /** Effective node kind (defaults to "agent" for old graphs). */
  kind?: NodeKind;
  /** Current attempt, 1-based. */
  attempt?: number;
  maxAttempts?: number;
  /** Workspace id: "main" or a branch id ("<sourceId>/<rootId>"). */
  workspace?: string;
  /** Absolute folder the node runs in; present for branch nodes. */
  workspaceDir?: string;
  /** Exit status of a command node. */
  exitCode?: number;
  /** Commit hashes produced by a milestone node. */
  commits?: string[];
  /** Pick-one join: the chosen branch root id. */
  picked?: string;
  /** Join: branches merged into the parent workspace. */
  mergedBranches?: string[];
  /** Join: branches whose merge conflicted and was handed to the resolver agent. */
  conflicts?: string[];
  /** Transient model-error resumes used in the current attempt. */
  resumes?: number;
  /** Maximum automatic resumes per attempt. */
  maxResumes?: number;
  /** ISO time of a pending automatic resume; present only while waiting. */
  resumeAt?: string;
  /** Text of the last transient model error. */
  lastModelError?: string;
  /** True when Retry would continue the node's existing conversation. */
  resumable?: boolean;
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
  /** ask_user options, when supplied; older run states only carry text. */
  options?: string[];
  reason?: string;
  resolved?: boolean;
}

export interface LiveRunState {
  status: GraphStatus;
  nodes: Record<string, LiveNode>;
  inbox: LiveInboxItem[];
}
