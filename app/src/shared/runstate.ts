// Live run state: durable in the engine's SQLite database, never written to graph.json.

import type { NodeKind } from "./types.ts";

export type NodeStatus = "waiting" | "running" | "done" | "failed" | "skipped";
export type GraphStatus = "draft" | "running" | "paused" | "done" | "attention" | "finished";

/** Where a node ran. Container nodes get a lane clone, a container and a per-node PR. */
export type NodeIsolation = "container" | "host";

/** State of a per-node pull request (local record or GitHub PR). */
export type PrState = "open" | "approved" | "merged" | "closed";

/** One round of the reviewer conversation for a node. */
export interface ReviewRound {
  round: number;
  verdict: "approve" | "changes";
  comments: string;
  createdAt?: string;
}

/** The PR record of one node. Present for every container node after its first submission. */
export interface NodePrRecord {
  /** Local PR id (e.g. "local://<graph>/<node>") or the GitHub PR number as a string. */
  id: string;
  /** Backend used for this PR. */
  backend: "local" | "github";
  title: string;
  body: string;
  /** Target branch (gv/<graph> or gv/<graph>/f/<root>). */
  base: string;
  /** Node branch (gv/<graph>/n/<node>). */
  head: string;
  /** `git diff --stat` of head vs base at creation, optionally updated on later rounds. */
  diffStat: string;
  state: PrState;
  /** GitHub PR url when backend is "github". */
  url?: string;
  rounds: ReviewRound[];
  mergedAt?: string;
  mergeCommit?: string;
}

/** One lane's directory and container, recorded on the run. */
export interface LaneInfo {
  /** Stable id from app/src/shared/lanes.ts. */
  id: string;
  /** Absolute clone directory under <graphview data>/lanes/<project hash>/<graph>/<lane>. */
  dir: string;
  /** "host" when this lane's current node opted out of containers. */
  isolation: NodeIsolation;
  /** Podman container name (gv-<short project hash>-<graph>-<lane>), absent for host lanes. */
  container?: string;
  /** Node currently using the lane, if any. */
  node?: string;
  /** Content hash of the image the container was started from. */
  imageHash?: string;
}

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
  /** Condition: the chosen route; agent feeding a condition: the route it submitted. */
  route?: string;
  /** Effective isolation of this node's execution ("container" by default). */
  isolation?: NodeIsolation;
  /** Lane id and container used by this node (container nodes). */
  lane?: string;
  /** The node's pull request (container nodes only; command nodes PR without review). */
  pr?: NodePrRecord;
  /** Review rounds used out of settings.reviewRounds. */
  reviewRounds?: number;
  /** True when a reviewer asked for changes and this node is reworking them. */
  reviewRequested?: boolean;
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
  /** Lanes created for this run, keyed by lane id. Optional on old runs. */
  lanes?: Record<string, LaneInfo>;
  /** Notes added by the engine (uncommitted changes left out, container port recreate, image rebuild, ...). */
  notes?: string[];
  /** When the graph was finished, and the status it had before finishing. */
  finishedAt?: string;
  previousStatus?: GraphStatus;
}
