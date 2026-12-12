// Design (graph.json) types. Run state lives separately (see runstate.ts).
// A node without `kind` is an "agent". Limits (attempts, parallelism, timeouts...) are never graph
// fields: they live in the global run settings (see settings.ts, RunSettings).

export interface InputContract {
  /** File paths / globs this node reads. Each must be produced by an upstream node. */
  files: string[];
}

/** One named check in a multi-check list (B11). */
export interface NamedCheck {
  /** Unique (within the list), non-empty label; results are recorded under it. */
  name: string;
  /** Shell command run in the node's workspace (or `cwd`) before its output is accepted. */
  command: string;
  /** Optional working directory, relative to the lane/workspace root and inside it. */
  cwd?: string;
}

export interface OutputContract {
  /** File paths / globs this node writes. May be [] for join, condition and milestone nodes. */
  files: string[];
  /** Every node also hands over a written summary. */
  summary: true;
  /** Optional check command run in the node's workspace before its output is accepted.
   *  A single command string (legacy) or an ordered list of named checks, all of which must pass. */
  check?: string | NamedCheck[] | null;
}

/** Normalize `output.check` to a list: legacy string -> one check named "check"; absent/blank -> []. */
export function normalizeChecks(check: string | NamedCheck[] | null | undefined): NamedCheck[] {
  if (typeof check === "string") return check.trim() ? [{ name: "check", command: check }] : [];
  if (Array.isArray(check)) return check.filter((c) => c && typeof c.command === "string" && c.command.trim() !== "");
  return [];
}

/**
 * Lexical containment for a check `cwd`: returns the path segments inside the lane root, or null
 * when `cwd` is absolute or escapes it (`..` past the root). Pure string work so the client bundle
 * needs no `node:path`.
 */
export function checkCwdSegments(cwd: string | undefined | null): string[] | null {
  if (cwd == null || cwd === "" || cwd === ".") return [];
  if (cwd.startsWith("/") || cwd.startsWith("\\") || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(cwd) || cwd.startsWith("~")) return null;
  const segs: string[] = [];
  for (const part of cwd.split(/[\\/]+/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") { if (!segs.length) return null; segs.pop(); continue; }
    segs.push(part);
  }
  return segs;
}

export type NodeKind = "agent" | "condition" | "join" | "milestone" | "subgraph";

/** One way out of a subgraph node: a child node (optionally through one of its condition routes). */
export interface SubgraphExit {
  node: string;
  /** Set when the exit leaves through this route of a condition node. */
  route?: string;
}

/** A subgraph node runs its own child graph inline. Entries are derived (no incoming child edge); exits are explicit. */
export interface SubgraphSpec {
  /** Child definition; its name/version are display-only (the parent owns persistence and versioning). */
  graph: Graph;
  /** Non-empty; each names a child node. */
  exits: SubgraphExit[];
}

/** A node kind id: a builtin kind, or an extension kind "ext:<extId>:<kindName>". */
export type NodeKindId = NodeKind | `ext:${string}`;

/** One way out of a condition node. Route names are unique within the node. */
export interface ConditionRoute {
  /** ^[a-z0-9][a-z0-9-]{0,31}$ */
  name: string;
  /** Shown to an upstream agent so it knows when to pick this route. */
  description: string;
}

/** Routing rules for a condition node. The route is chosen by the agent that ends the conversation with submit_route. */
export interface ConditionSpec {
  /** At least two routes. */
  routes: ConditionRoute[];
  /** Name of one of the routes, used when no route is chosen. */
  default?: string;
}

export interface JoinSpec {
  mode: "merge-all" | "pick-one";
  /** Required for pick-one, forbidden for merge-all. */
  pickBy?: "agent" | "user";
  /** Required when pickBy is "agent". */
  criteria?: string;
}

/**
 * An extra host path bind-mounted into a container node. Paths are absolute or start with "~",
 * have no ".." segment or NUL, and may not be a protected system directory or its parent.
 * "why" is a non-empty sentence shown in the approval UI. At most 10 per node.
 */
export interface NodeMount {
  path: string;
  /** Read-only unless the node needs to write there. */
  mode: "ro" | "rw";
  /** Non-empty reason, e.g. "needs ~/.config/hypr to verify the keybindings". */
  why: string;
}

/**
 * Network egress of a node. Omitted means "open" (no restriction). "offline" disables networking;
 * "allowlist" only reaches the listed hosts (through the lane's proxy). A lane takes the most
 * restrictive policy of its nodes.
 */
export type Egress =
  | { mode: "open" }
  | { mode: "offline" }
  | { mode: "allowlist"; hosts: string[]; why: string };

/**
 * Running environment of a node. Omitted means "container" (Podman rootless, root inside maps to the host user).
 * "host" runs in the server process with today's command gate and lock; it exists only for tasks that need the
 * real machine (desktop/Hyprland, ~/.config, hardware). Allowed on agent nodes.
 */
export type Isolation = "container" | "host";

export interface GraphNode {
  id: string;
  title: string;
  /** Required by the type; use "" for join/milestone nodes that need no prompt (join: resolver/picker guidance; milestone: review guidance). */
  prompt: string;
  input: InputContract;
  output: OutputContract;
  /** Allowed on agent, join and condition nodes; forbidden on milestone. */
  model?: string;
  /** Missing means "agent". An "ext:<extId>:<kindName>" kind is declared by an extension manifest. */
  kind?: NodeKindId;
  /** Extension-kind options, validated against the kind's configSchema (at most 8 KB serialized). */
  config?: Record<string, unknown>;
  /** Required on join nodes, forbidden elsewhere. */
  join?: JoinSpec;
  /** Required on condition nodes, forbidden elsewhere. */
  condition?: ConditionSpec;
  /** Required on subgraph nodes, forbidden elsewhere. */
  subgraph?: SubgraphSpec;
  /** Extra skills for this node, on top of the default skills. Agent, condition and join nodes; at most 20 distinct names. */
  skills?: string[];
  /** Default "container". Agent nodes only. */
  isolation?: Isolation;
  /**
   * Extra host paths bind-mounted at the SAME absolute path in the lane container. Agent and join nodes
   * only; at most 10. The container's lane clone is always mounted rw and needs no entry here.
   */
  mounts?: NodeMount[];
  /**
   * Network egress policy. Agent and join nodes only; omitted means open. A non-open policy is
   * only enforceable in container isolation.
   */
  egress?: Egress;
}

export interface GraphEdge {
  from: string;
  to: string;
  /** The contract handed over, shown on the edge. */
  label: string;
  /** A fork edge starts a git branch and lane, snapshotted from `from`'s target branch at the fork point. */
  fork?: boolean;
  /** Route an edge leaving a condition belongs to; forbidden on other edges. */
  route?: string;
}

/** Preset services a graph may declare. Only these two kinds exist; no image, port or password fields. */
export type ServiceKind = "postgres" | "redis";

/** One graph-level service. Each lane gets its own sidecar, network, volume and generated credentials. */
export interface GraphService {
  kind: ServiceKind;
  /** Optional repo-relative seed file: .sql for postgres, redis command lines for redis. */
  seed?: string;
}

/** An extension a graph was applied with, pinned by manifest digest so an edit cannot swap it silently. */
export interface GraphExtensionPin {
  id: string;
  version: string;
  digest: string;
}

export interface Graph {
  name: string;
  goal: string;
  version: number;
  defaultModel?: string;
  nodes: GraphNode[];
  edges: GraphEdge[];
  /** At most one per kind, at most 2 total. Absent means no services (old graphs stay valid). */
  services?: GraphService[];
  /** Extensions this graph's ext: kinds/tools come from. Stamped at Apply. */
  extensions?: GraphExtensionPin[];
}
