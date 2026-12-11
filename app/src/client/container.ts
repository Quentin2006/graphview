/** Pure helpers for the container / lane / PR UI. No DOM or network access. */
import type { NodeMount } from "../shared/types.ts";
import type { GraphPrInfo, NodeIsolation } from "../shared/runstate.ts";

/** Shape returned by GET .../containers and .../containers/:lane (see engine/podman.ts). */
export interface ListeningPort {
  port: number;
  address: string;
  process: string;
  reachable: boolean;
}
export interface PublishedPort {
  containerPort: number;
  hostPort: number | null;
  hostIp: string;
}
export interface ContainerProcess {
  [key: string]: string;
}
export interface LaneInspection {
  name: string;
  status: string;
  image: string;
  labels: Record<string, string>;
  node?: string;
  processes: ContainerProcess[];
  listening: ListeningPort[];
  published: PublishedPort[];
  /** Worker the lane runs on; absent = local. */
  workerId?: string;
  workerLabel?: string;
  /** True when the worker could not be reached (the rest of the fields are a stub). */
  offline?: boolean;
}

/** Short name for display: gv-abc12345-graph-lane -> lane (the distinguishing part). */
export function containerShortName(name: string): string {
  const parts = name.split("-");
  return parts.length >= 3 ? parts.slice(2).join("-") : name;
}

/** Image tag or digest, shortened for a compact row. */
export function shortImage(image: string): string {
  if (!image) return "";
  const digest = image.indexOf("@");
  if (digest >= 0) return image.slice(0, digest + 9) + "…";
  const slash = image.lastIndexOf("/");
  const tag = image.slice(slash + 1);
  return tag.length > 32 ? tag.slice(0, 31) + "…" : tag;
}

/** First cells of `podman top` rows, in a stable display order. */
const PROCESS_FIELDS = ["PID", "USER", "COMMAND", "ARGS"] as const;
export function processColumns(processes: ContainerProcess[]): Array<{ key: string; label: string }> {
  const keys = new Set<string>();
  for (const row of processes) for (const key of Object.keys(row)) keys.add(key);
  const preferred = PROCESS_FIELDS.filter((k) => keys.has(k));
  return [...preferred, ...[...keys].filter((k) => !preferred.includes(k as typeof preferred[number])).sort()]
    .map((key) => ({ key, label: key }));
}

/** Process cell text; missing fields stay empty instead of showing "undefined". */
export function processCell(row: ContainerProcess, key: string): string {
  return row[key] ?? "";
}

/** A port is clickable only with a freshly published, non-null host port. */
export function browserUrl(hostPort: number): string {
  return `http://127.0.0.1:${hostPort}/`;
}

/** Resolve the host port to use for an iframe: the requested container port first,
 *  then the first reachable listening port, then any published port with a host port.
 *  Returns null when nothing is published right now (host ports are never remembered). */
export function browserHostPort(inspection: LaneInspection | null, containerPort = 3000): number | null {
  if (!inspection) return null;
  const published = inspection.published ?? [];
  const direct = published.find((p) => p.containerPort === containerPort && p.hostPort !== null);
  if (direct) return direct.hostPort!;
  const reachable = (inspection.listening ?? []).filter((p) => p.reachable);
  for (const port of reachable) {
    const hit = published.find((p) => p.containerPort === port.port && p.hostPort !== null);
    if (hit) return hit.hostPort!;
  }
  const first = published.find((p) => p.hostPort !== null);
  return first ? first.hostPort! : null;
}

/** Exact published host port for one container port, or null (no fallback chain, unlike browserHostPort). */
export function hostPortForContainerPort(inspection: LaneInspection | null, containerPort: number): number | null {
  return inspection?.published?.find((p) => p.containerPort === containerPort && p.hostPort !== null)?.hostPort ?? null;
}

/** The six branches of the Container tab. Pure selector so the state machine is testable without React. */
export type ContainerTabState = "none" | "host" | "loading" | "missing" | "error" | "up";

/**
 * Pick the Container tab branch from live-record + fetch-outcome facts.
 * Precedence: host, then no-lane, then a valid inspection (wins over stale error/missing flags so a
 * failed background poll keeps the last good data), then not-yet-settled, then the settled outcome.
 */
export function containerTabState(input: {
  isolation?: NodeIsolation;
  lane?: string | null;
  inspection?: LaneInspection | null;
  /** A fetch for this lane has settled (success, 404/empty, or error). */
  settled?: boolean;
  /** Last settled outcome was a 404 or an empty 200. */
  missing?: boolean;
  /** Last settled outcome was a non-404 failure (already humanized by the caller). */
  error?: string;
}): ContainerTabState {
  if (input.isolation === "host") return "host";
  if (!input.lane) return "none";
  if (input.inspection?.name) return "up";
  if (!input.settled) return "loading";
  if (input.missing) return "missing";
  if (input.error) return "error";
  return "loading";
}

/** Labels for the process name of a listening socket when `ss` has no user. */
export function portProcess(port: ListeningPort): string {
  return port.process?.trim() || "unknown process";
}

/** Address to display for a listener; `*` means all interfaces inside the container. */
export function listenAddress(port: ListeningPort): string {
  return port.address || "*";
}

/** Message for a listening port that has no current host publication. */
export function unreachableHint(port: ListeningPort): string {
  return `Not reachable from the browser: serve on one of the published ports configured in Settings → Run.`;
}

/** Effective isolation of a node: "container" unless explicitly opted out. */
export function effectiveIsolation(node: { isolation?: NodeIsolation }): NodeIsolation {
  return node.isolation ?? "container";
}

/** Short label for the isolation badge on cards and in the panel. */
export function isolationLabel(isolation: NodeIsolation | undefined): "Container" | "Host" {
  return isolation === "host" ? "Host" : "Container";
}

/** Normalize a mount for display: mode badge and the human reason. */
export function mountLabel(m: NodeMount): string {
  return `${m.path} (${m.mode}) — ${m.why}`;
}

/** Labels for PR states, with a calm description for each. */
export const PR_STATE_LABEL: Record<GraphPrInfo["state"], string> = {
  open: "Open",
  merged: "Merged",
};

/** Short PR identity: "#12" for GitHub, a compact local id otherwise. */
export function prId(pr: GraphPrInfo): string {
  return pr.number ? `#${pr.number}` : "Local graph PR";
}

/** True when the PR has a GitHub link worth rendering. */
export function prHref(pr: GraphPrInfo): string | null {
  return pr.backend === "github" && pr.url ? pr.url : null;
}
