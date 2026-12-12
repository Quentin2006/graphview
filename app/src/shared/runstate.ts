// Live run state: durable in the engine's SQLite database, never written to graph.json.

import type { NodeKind, ServiceKind } from "./types.ts";
import type { NodeOrigin, RunLineage } from "./lineage.ts";

export type NodeStatus = "waiting" | "running" | "done" | "failed" | "skipped" | "held" | "needs-user";
export type GraphStatus = "draft" | "running" | "paused" | "done" | "attention" | "finished";

/** Where a node ran. Container nodes get a lane clone and a container. */
export type NodeIsolation = "container" | "host";

/** One lane's directory and container, recorded on the run. */
export interface LaneInfo {
  /** Stable id from app/src/shared/lanes.ts. */
  id: string;
  /** Absolute clone directory: ~/.local/share/graphview/<project id>/lanes/<project id>/<graph>/<lane>. */
  dir: string;
  /** "host" when this lane's current node opted out of containers. */
  isolation: NodeIsolation;
  /** Podman container name (gv-<short project hash>-<graph>-<lane>), absent for host lanes. */
  container?: string;
  /** Node currently using the lane, if any. */
  node?: string;
  /** Content hash of the image the container was started from. */
  imageHash?: string;
  /** sha256 of the run config (image, mounts, env file, ports) the container was created with. */
  fingerprint?: string;
  /** Worker this lane runs on; absent = local (this machine). */
  workerId?: string;
  /** Placement epoch: bumped on every re-placement so a stale worker's writes are rejected. */
  epoch?: number;
  /** Per-lane service sidecars. Never contains passwords or ports. */
  services?: ServiceInfo[];
}

/** One service sidecar of a lane, recorded on the run. Credentials and ports are never stored. */
export interface ServiceInfo {
  kind: ServiceKind;
  container: string;
  network: string;
  volume: string;
  image: string;
  status: "starting" | "ready" | "seeded" | "failed";
  seedHash?: string;
  error?: string;
}

/** One model's token/cost totals. `costTotal` is the catalog cost (pi-ai `cost.total`). */
export type ModelUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  costTotal: number;
};

/** A node's (or the whole graph's) mirrored token usage: summed totals plus a per-model breakdown.
 *  `known` is false when no usage snapshot was ever captured (old runs), so the UI can say so instead of showing 0. */
export type NodeUsage = ModelUsage & {
  byModel: Record<string, ModelUsage>;
  known: boolean;
};

/** One continuous stretch of work on a node. An attempt can span pause → resume, so timing uses segments, not attempts. */
export type RunSegment = {
  /** 1-based attempt this segment belongs to. */
  attempt: number;
  /** ISO. */
  startedAt: string;
  /** ISO; absent while the segment is still open. */
  endedAt?: string;
  endReason?: "done" | "failed" | "needs-user" | "paused" | "superseded" | "interrupted";
  conversationId?: number | null;
};

export type NodeEvidence = {
  checks: Array<{ command: string; exitCode: number; durationMs: number; outputTail: string }>;
  outputs: Array<{ path: string; sha256: string }>;
  reports: Array<{ path: string; kind: "junit" | "vitest"; tests: number; passed: number; failed: number }>;
  /** False when a report or output could not be read and verified. */
  verified: boolean;
}

export interface LiveNode {
  status: NodeStatus;
  /** The node's Pi conversation, null before it starts. */
  conversationId: number | null;
  /** ISO of the node's first start (kept across retries); absent on old runs. */
  startedAt?: string;
  /** Timing segments, oldest first (capped; the oldest are dropped first). */
  segments?: RunSegment[];
  /** True when the segment cap dropped older segments. */
  segmentsTruncated?: boolean;
  finishedAt?: string;
  summary?: string;
  /** Files the node's declared outputs resolved to, recorded at completion. */
  outputFiles?: string[];
  /** Durable completion evidence. Legacy runs without it are unverified. */
  evidence?: NodeEvidence;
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
  /** Pick-one join: the chosen branch root id. */
  picked?: string;
  /** Join: branches merged into the parent workspace. */
  mergedBranches?: string[];
  /** Join: branches whose merge conflicted and was handed to the resolver agent. */
  conflicts?: string[];
  /** Transient model-error resumes used in the current attempt. */
  resumes?: number;
  /** Quota/rate-limit cooldowns used in the current attempt (never spends an attempt). */
  quotaResumes?: number;
  /** True while this node's pending resume is a quota cooldown, not a short transient resume. */
  quotaParked?: boolean;
  /** Model ref ("provider/model") this node's conversation runs on; drives cooldown display. */
  model?: string;
  /** Maximum automatic resumes per attempt. */
  maxResumes?: number;
  /** ISO time of a pending automatic resume; present only while waiting. */
  resumeAt?: string;
  /** Text of the last transient model error. */
  lastModelError?: string;
  /** True when Retry would continue the node's existing conversation. */
  resumable?: boolean;
  /** Condition: the chosen route. */
  route?: string;
  routeReason?: string;
  /** Back-edge pass counts keyed by target node ID on the source condition. */
  loopPasses?: Record<string, number>;
  checkFailures?: number;
  /** Workspace marker (tree/diff fingerprint) at the previous failed output check; null/absent on old runs. */
  lastCheckFailSha?: string | null;
  /** Consecutive check failures whose submission made no file changes since the previous failed check. */
  noProgressChecks?: number;
  /** Effective isolation of this node's execution ("container" by default). */
  isolation?: NodeIsolation;
  /** Lane id and container used by this node (container nodes). */
  lane?: string;
  /** Worker this node's lane runs on and its display label; absent = local. */
  workerId?: string;
  workerLabel?: string;
  /** Mirrored token usage (archived conversations folded in). Absent on old runs / never-started nodes. */
  usage?: NodeUsage;
  /** "warn" when this node's totalTokens passed the tokenWarnAt run setting. Stop is graph-level only. */
  budget?: "warn" | "stop";
  /** View-only rollup for an inline child graph. */
  subgraph?: { depth: number; counts: Record<string, number> };
  /** Lane checkpoint commit shas (start of current attempt / last boundary). Absent on old runs and host nodes. */
  checkpointStartSha?: string | null;
  checkpointLastSha?: string | null;
  /** True when the user stopped this single node; it stays waiting until Retry/Resume. */
  stopped?: boolean;
  /** Incremental re-run provenance: fingerprints of the spec, the inputs and the output. Absent on old runs. */
  specFp?: string;
  inputFp?: string;
  outputFp?: string;
  /** True when this node's result was reused instead of executed. */
  cached?: boolean;
  /** Why this node can no longer be reused (reason codes only; cleared when it runs again). */
  staleReasons?: string[];
  /** Set when this node's result was seeded from a continued run or a grafted donor. */
  origin?: NodeOrigin;
  /** Race nodes only: every attempt, and the winner once picked. */
  race?: { attempts: RaceAttemptInfo[]; picked?: string };
}

export type LiveInboxKind = "question" | "held" | "failed" | "raise";

/** One typed ask_user option: `id` is the stable value the answer must equal, `label` is what the picker shows. */
export type AskOption = {
  id: string;
  label: string;
};

export interface LiveInboxItem {
  id: string;
  kind: LiveInboxKind;
  node: string;
  conversationId: number;
  /** The parked tool task to signal for question/held items; null for failures. */
  taskId: number | null;
  /** The question, the command or the failure text. */
  text: string;
  /**
   * ask_user options, when supplied; older run states only carry text. Typed options are {id,label};
   * legacy items (e.g. join pick-by-user) carry plain strings, where the string is both id and label.
   * Consumers must accept both shapes.
   */
  options?: Array<string | AskOption>;
  reason?: string;
  resolved?: boolean;
  /**
   * Who is handling a raise: "architect" while its background turn is queued or running (the user need not act yet),
   * "user" once the Architect could not fix it (notify_user, or its turn ended) or no Architect exists. Absent on old runs.
   */
  to?: "architect" | "user";
}

/** One race attempt on a `race` node, as recorded for the rollup view. */
export interface RaceAttemptInfo {
  /** Synthetic attempt node id, e.g. "work--r2". */
  id: string;
  status: NodeStatus;
  /** True when the attempt was accepted (its output.check, if any, passed). */
  checkPassed: boolean;
  summary?: string;
  failure?: string;
  model?: string;
  outputFiles?: string[];
  /** Lane id and clone directory of the attempt (for diff links); gone after cleanup. */
  lane?: string;
  workspaceDir?: string;
}

/** One run-control action the Architect took on the running graph (action log). */
export type ArchitectAction = {
  id: string;
  /** ISO time. */
  time: string;
  /** Tool name: pause_run, resume_run, edit_graph, restart_node, message_node, release_node, notify_user. */
  tool: string;
  /** One line, e.g. "Removed node lint". */
  title: string;
  /** Short reason the Architect gave. */
  reasoning: string;
  /** The graph diff, the message sent, ... */
  details: string;
};

/** The current graph PR, not a record of individual node submissions. */
export type GraphPrInfo = {
  backend: "local" | "github";
  base: string;
  head: string;
  headSha: string;
  state: "open" | "merged";
  number?: number;
  url?: string;
}

export interface LiveRunState {
  status: GraphStatus;
  /** Identifies one logical run (one RunDoc lifetime); absent on old runs. */
  runId?: string;
  /** ISO of the run's first start; absent on old runs. */
  startedAt?: string;
  nodes: Record<string, LiveNode>;
  inbox: LiveInboxItem[];
  graphPr?: GraphPrInfo;
  /** Identity of this run's lineage: where it was continued from. Absent on legacy runs. */
  lineage?: RunLineage;
  /** Lanes created for this run, keyed by lane id. Optional on old runs. */
  lanes?: Record<string, LaneInfo>;
  /** Notes added by the engine (uncommitted changes left out, container port recreate, image rebuild, ...). */
  notes?: string[];
  /** When the graph was finished, and the status it had before finishing. */
  finishedAt?: string;
  previousStatus?: GraphStatus;
  /** What the Architect did to this run, oldest first. */
  actions?: ArchitectAction[];
  /** Token usage summed across all nodes (Architect conversations are not counted in v1). */
  usage?: NodeUsage;
  /** Graph token budget: warn past tokenWarnAt, stop past tokenStopAt (both 0 = off). */
  budget?: "warn" | "stop";
  /** Auto-replan summary; the queued batch and proposal text stay in the run doc. */
  replan?: { pending: number; active: boolean; plans: number; added: number };
  /** Node-proposal summary (text is not part of the polled view). */
  proposalCounts?: { pending: number };
  /** Active per-"provider/model" quota cooldown ends (ISO), keyed by model ref. */
  providerCooldowns?: Record<string, string>;
}

/** Raise items still waiting for the user (not for the Architect). */
export const needsUser = (item: LiveInboxItem): boolean => !item.resolved && !(item.kind === "raise" && item.to === "architect");

/** Rollup/design id owning a synthetic race attempt (`<id>--rN`) or join id (`<id>--racejoin`) in the live view. */
export function raceOwnerId(nodes: Readonly<Record<string, LiveNode | undefined>> | undefined, id: string): string | undefined {
  if (!nodes) return undefined;
  // The live view keeps the synthetic attempt/join entries next to the rollup, so an existing
  // nodes[id] is no proof that id is a real design node: match the rollup's race mapping first.
  for (const [owner, n] of Object.entries(nodes)) {
    if (n?.race && (id === `${owner}--racejoin` || n.race.attempts.some((a) => a.id === id))) return owner;
  }
  return undefined;
}

/** Identify newly stopped nodes even if another inbox item was resolved between client polls. */
export function maxAttemptRaiseIds(run: LiveRunState | null | undefined): string[] {
  if (!run) return [];
  // Live nodes are rollup-keyed: a race attempt's status lives on the rollup's race.attempts,
  // and a race join's status is the rollup's own.
  const nodeStatus = (id: string): NodeStatus | undefined => {
    const owner = raceOwnerId(run.nodes, id);
    if (!owner) return run.nodes[id]?.status;
    const rollup = run.nodes[owner]!;
    return rollup.race?.attempts.find((a) => a.id === id)?.status ?? rollup.status;
  };
  return run.inbox.filter((i) => !i.resolved && i.kind === "raise" && i.reason === "max-attempts" && i.to !== "architect" &&
    nodeStatus(i.node) === "needs-user").map((i) => i.id);
}
