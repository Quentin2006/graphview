// Design (graph.json) types. Run state lives separately (see runstate.ts).
// All node-kind fields are additive: a graph.json written before node kinds existed
// stays valid, with every node implicitly an "agent" node.

export interface InputContract {
  /** File paths / globs this node reads. Each must be produced by an upstream node. */
  files: string[];
}

export interface OutputContract {
  /** File paths / globs this node writes. May be [] for command, join and milestone nodes. */
  files: string[];
  /** Every node also hands over a written summary. */
  summary: true;
  /** Optional check command; not allowed on milestones. */
  check?: string;
}

export type NodeKind = "agent" | "command" | "join" | "milestone";

export interface JoinSpec {
  mode: "merge-all" | "pick-one";
  /** Required for pick-one, forbidden for merge-all. */
  pickBy?: "agent" | "user";
  /** Required when pickBy is "agent". */
  criteria?: string;
}

export interface MilestoneSpec {
  /** Default false. When true the proposed commit is held for user Allow/Deny. */
  approve?: boolean;
  /** Default "graph": commit graph-produced outputs. "working-tree": commit everything in the main tree that differs from HEAD. */
  scope?: "graph" | "working-tree";
}

export interface GraphNode {
  id: string;
  title: string;
  /** Required by the type; use "" for command/join/milestone nodes that need no prompt (Join may use it as resolver/picker guidance, milestone as commit-message guidance). */
  prompt: string;
  input: InputContract;
  output: OutputContract;
  /** Allowed on agent, command (forbidden) and join; forbidden on milestone. */
  model?: string;
  /** Missing means "agent". */
  kind?: NodeKind;
  /** 1..5, default 1. Not allowed on milestone. */
  maxAttempts?: number;
  /** Required on command nodes, forbidden elsewhere. Run with bash in the node's workspace. */
  command?: string;
  /** 1..3600, default 600. Command nodes only. */
  timeoutSec?: number;
  /** Required on join nodes, forbidden elsewhere. */
  join?: JoinSpec;
  /** Milestone nodes only. */
  milestone?: MilestoneSpec;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** The contract handed over, shown on the edge. */
  label: string;
  /** A fork edge starts a branch in a detached worktree snapshotted from `from`'s workspace. */
  fork?: boolean;
}

export interface Graph {
  name: string;
  goal: string;
  version: number;
  defaultModel?: string;
  parallelCap: number;
  nodes: GraphNode[];
  edges: GraphEdge[];
}
