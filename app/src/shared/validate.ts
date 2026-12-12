import picomatch from "picomatch";
import type { Egress, Graph, GraphEdge, GraphNode, Isolation, NodeKind, NodeMount, SubgraphExit } from "./types.ts";
import { SKILL_NAME_RE } from "./skills.ts";
import { RUN_SETTINGS_KEYS } from "./settings.ts";
import { EXTENSION_CONFIG_MAX_CHARS, EXTENSION_ID_RE, isExtKind, parseExtKind, validateConfigValue, type KindRegistry } from "./extensions.ts";

export type { ConditionRoute, ConditionSpec, NodeKind } from "./types.ts";
export type ValidationResult = { ok: true; graph: Graph } | { ok: false; errors: string[] };

/** Optional extension registry: without one, only builtin kinds exist (every current caller). */
export interface ValidateOptions {
  kinds?: KindRegistry;
}

/** The effective isolation of a node: omitted means container. */
export function effectiveIsolation(node: GraphNode): Isolation {
  return node.isolation ?? "container";
}

/** The effective network egress of a node: omitted means open. */
export function effectiveEgress(node: GraphNode): Egress {
  return node.egress ?? { mode: "open" };
}

/** A fork group's computed workspace information. */
export interface ForkGroupInfo {
  source: string;
  parentWorkspace: string;
  join: string;
  branches: Array<{ root: string; workspace: string; nodes: string[] }>;
}

export interface WorkspaceAnalysis {
  workspaceOf: Record<string, string>;
  groups: ForkGroupInfo[];
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Simple, safe node ids: no dots, slashes, tildes, carets or spaces. */
export const NODE_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * The node's kind id as written: an absent `kind` means "agent", and an extension kind keeps its
 * full "ext:<extId>:<kindName>" string for persistence and display. Typed as NodeKind for now:
 * the engine only learns extension kinds through baseKind().
 */
export function nodeKind(n: GraphNode): NodeKind {
  return (n.kind ?? "agent") as NodeKind;
}

/**
 * The builtin kind a node behaves as. Extension kinds declare a base of "agent" or "condition";
 * an unknown extension kind falls back to "agent" (checkShape has already reported it).
 */
export function baseKind(n: GraphNode, kinds?: KindRegistry): NodeKind {
  const kind = (n.kind ?? "agent") as string;
  if (!isExtKind(kind)) return kind as NodeKind;
  return kinds?.get(kind)?.base ?? "agent";
}

/** What a node's kind may do structurally. Builtin kinds keep today's rules. */
export interface KindCapabilities {
  branchRoot: boolean;
  routes: boolean;
}

export function kindCapabilities(n: GraphNode, kinds?: KindRegistry): KindCapabilities {
  const kind = (n.kind ?? "agent") as string;
  const def = isExtKind(kind) ? kinds?.get(kind) : undefined;
  const base = isExtKind(kind) ? def?.base ?? "agent" : (kind as NodeKind);
  if (!isExtKind(kind)) return { branchRoot: base === "agent", routes: base === "condition" };
  return {
    branchRoot: def?.capabilities?.branchRoot ?? base === "agent",
    routes: def?.capabilities?.routes ?? base === "condition",
  };
}

/** Route name syntax: lowercase letters/digits/hyphens, 1..32 characters. */
export const ROUTE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** The condition child of an agent node, if any. */
export function conditionOf(g: Graph, nodeId: string): GraphNode | undefined {
  return g.nodes.find((n) => nodeKind(n) === "condition" && g.edges.some((e) => e.from === nodeId && e.to === n.id));
}

/** Edges leaving a condition grouped by route name; every route is present, even when it has no edges. */
export function routeEdges(g: Graph, conditionId: string): Record<string, GraphEdge[]> {
  const n = g.nodes.find((x) => x.id === conditionId);
  const spec = n && nodeKind(n) === "condition" ? n.condition : undefined;
  const out: Record<string, GraphEdge[]> = {};
  if (spec) for (const r of spec.routes) out[r.name] = [];
  for (const e of g.edges) {
    if (e.from === conditionId && e.route !== undefined && out[e.route]) out[e.route]!.push(e);
  }
  return out;
}

// ---- loops ---------------------------------------------------------------
/**
 * The loop (back) edges of a graph: route edges leaving a condition whose target is an ancestor of
 * that condition. Found by a depth-first walk from the entry nodes (non-route edges first, so a
 * condition's forward routes are explored before its loop routes); an edge reaching a node still on
 * the walk's path is a back edge only when it is a route edge. Any other cycle is left in place for
 * validateGraph to report. Order follows graph.edges. Safe to call on invalid graphs.
 */
export function backEdges(g: Graph, kinds?: KindRegistry): GraphEdge[] {
  const nodeIds = new Set(g.nodes.map((n) => n.id));
  const kindOf = new Map(g.nodes.map((n) => [n.id, baseKind(n, kinds)]));
  const edges = (Array.isArray(g.edges) ? g.edges : []).filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to) && e.from !== e.to);
  const isRoute = (e: GraphEdge) => e.route !== undefined && kindOf.get(e.from) === "condition";
  const outOf = new Map<string, GraphEdge[]>(g.nodes.map((n) => [n.id, []]));
  const inAll = new Map<string, number>(g.nodes.map((n) => [n.id, 0]));
  const inPlain = new Map<string, number>(g.nodes.map((n) => [n.id, 0]));
  for (const e of edges) {
    outOf.get(e.from)!.push(e);
    inAll.set(e.to, inAll.get(e.to)! + 1);
    if (!isRoute(e)) inPlain.set(e.to, inPlain.get(e.to)! + 1);
  }
  for (const list of outOf.values()) list.sort((a, b) => Number(isRoute(a)) - Number(isRoute(b)));
  const roots = [
    ...g.nodes.filter((n) => inAll.get(n.id) === 0),
    ...g.nodes.filter((n) => inAll.get(n.id)! > 0 && inPlain.get(n.id) === 0),
    ...g.nodes,
  ].map((n) => n.id);
  const state = new Map<string, 1 | 2>();
  const found = new Set<GraphEdge>();
  for (const root of roots) {
    if (state.has(root)) continue;
    state.set(root, 1);
    const stack: Array<{ id: string; i: number }> = [{ id: root, i: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1]!;
      const list = outOf.get(top.id)!;
      if (top.i >= list.length) { state.set(top.id, 2); stack.pop(); continue; }
      const e = list[top.i++]!;
      const st = state.get(e.to);
      if (st === undefined) { state.set(e.to, 1); stack.push({ id: e.to, i: 0 }); }
      else if (st === 1 && isRoute(e)) found.add(e);
    }
  }
  return edges.filter((e) => found.has(e));
}

/** The same graph without its loop edges: the DAG the scheduler's readiness and the workspace analysis see. */
export function withoutBackEdges(g: Graph, kinds?: KindRegistry): Graph {
  const back = new Set(backEdges(g, kinds));
  return back.size ? { ...g, edges: g.edges.filter((e) => !back.has(e)) } : g;
}

/**
 * The nodes of a loop's body: the back edge's target, its condition, and every node on a path between them
 * (descendants of the target that are ancestors of the condition, back edges ignored).
 */
export function loopBody(g: Graph, back: GraphEdge, kinds?: KindRegistry): Set<string> {
  const isBack = new Set(backEdges(g, kinds));
  const out = new Map<string, string[]>(), inn = new Map<string, string[]>();
  for (const e of g.edges) {
    if (isBack.has(e)) continue;
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e.to);
    (inn.get(e.to) ?? inn.set(e.to, []).get(e.to)!).push(e.from);
  }
  const walk = (start: string, next: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>([start]);
    const todo = [start];
    while (todo.length) for (const t of next.get(todo.pop()!) ?? []) if (!seen.has(t)) { seen.add(t); todo.push(t); }
    return seen;
  };
  const down = walk(back.to, out), up = walk(back.from, inn);
  return new Set([...down].filter((id) => up.has(id)));
}

// ---- glob helpers --------------------------------------------------------
/** Strip leading "./", collapse duplicate slashes and "/./" segments, drop a trailing slash. */
export function normalizePath(p: string): string {
  let out = p.replace(/\/{2,}/g, "/").replace(/(^|\/)(\.\/)+/g, "$1");
  if (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1);
  return out;
}

const matchers = new Map<string, (s: string) => boolean>();
function matcher(glob: string) {
  let m = matchers.get(glob);
  if (!m) matchers.set(glob, (m = picomatch(glob, { dot: true })));
  return m;
}

/**
 * Does pattern `outer` cover everything named by `inner`? Sound: a glob `inner` is never
 * matched as text (so `src/*` does not cover `src/**`). A literal inner goes through the
 * matcher; a glob inner is covered only by equality or by a literal-prefix `X/**` (or `**`).
 */
export function covers(outer: string, inner: string): boolean {
  const o = normalizePath(outer), i = normalizePath(inner);
  if (o === i) return true;
  if (isLiteral(i)) return matcher(o)(i);
  if (o === "**") return true;
  if (o.endsWith("/**")) {
    const x = o.slice(0, -3);
    return isLiteral(x) && i.startsWith(x + "/");
  }
  return false;
}

const isLiteral = (p: string) => !picomatch.scan(p).isGlob;
const segs = (p: string) => p.split("/").filter(Boolean);
/** Static leading directory segments (the whole path for a literal). */
function staticBase(p: string): string[] {
  return isLiteral(p) ? segs(p) : segs(picomatch.scan(p).base);
}
const extOf = (p: string) => /^\*\.([A-Za-z0-9]+)$/.exec(segs(p).at(-1) ?? "")?.[1];

/**
 * Could two output patterns write the same file? Conservative: false only when provably disjoint.
 */
export function overlaps(a: string, b: string): boolean {
  // case-insensitive for this decision only (case-folding file systems): lower-case both
  const x = normalizePath(a).toLowerCase(), y = normalizePath(b).toLowerCase();
  if (x === y) return true;
  const lx = isLiteral(x), ly = isLiteral(y);
  if (lx && ly) return false; // two different literal files
  if (lx) return matcher(y)(x); // a literal names exactly one file
  if (ly) return matcher(x)(y);
  // both globs: disjoint if their static base directories don't nest
  const bx = staticBase(x), by = staticBase(y);
  const n = Math.min(bx.length, by.length);
  for (let i = 0; i < n; i++) if (bx[i] !== by[i]) return false;
  // or both end in "*.ext" with different literal extensions
  const ex = extOf(x), ey = extOf(y);
  if (ex && ey && ex !== ey) return false;
  return true; // unsure: report overlap
}

/** Why a declared path is unsafe, or null. */
export function pathProblem(p: string, kind: "input" | "output" = "input"): string | null {
  if (typeof p !== "string" || p.trim() === "") return "is empty";
  if (p.startsWith("/") || p.startsWith("\\") || /^[A-Za-z]:/.test(p) || p.startsWith("~")) return "is an absolute path";
  if (p.split(/[\\/]/).includes("..")) return 'contains a ".." segment';
  if (p.startsWith("!")) return "is a negation pattern";
  if (kind === "output" && ["", "."].includes(normalizePath(p))) return "refers to the whole project root";
  return null;
}

// ---- mount paths ---------------------------------------------------------
const PROTECTED_MOUNT_DIRS = [
  "/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/dev", "/proc", "/sys", "/var", "/home", "/root",
] as const;

// Whole subtrees that hold credentials, keys or process/kernel data: mounting any part exposes them,
// even read-only (a container can read and exfiltrate a mounted file). Shared with the server's
// authoritative mirror in server/engine/podman.ts, which applies them to the resolved path.
export const PROTECTED_MOUNT_SUBTREES = [
  "/proc", "/sys", "/root",
  // Host runtime state and sockets: session D-Bus, Wayland, keyring/gnupg agents, podman/libpod.
  // "/var/run" is the legacy symlink to "/run"; the server canonicalises it, this lexical mirror lists it.
  "/run", "/var/run",
  "/etc/ssh", "/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/sudoers.d", "/etc/ssl/private",
] as const;

// Home-relative credential stores. ~/.config covers Graphview's own credentials.json by default.
export const PROTECTED_HOME_SUBTREES = [
  ".ssh", ".aws", ".gnupg", ".kube", ".config", ".docker", ".netrc", ".git-credentials",
  ".local/share/keyrings", ".password-store",
] as const;

const insideOrEqual = (root: string, p: string): boolean => p === root || p.startsWith(root + "/");

const mountHome = (home?: string): string =>
  normalizePath(home ?? (typeof process !== "undefined" ? process.env.HOME ?? "/root" : "/root")) || "/";

/**
 * Lexical canonical form of a mount path: expand a leading `~`, collapse `//`, `.` segments and
 * trailing slashes. No fs in the browser, so this is purely lexical; the server's
 * canonicalMountPath additionally resolves symlinks before applying the same rules.
 */
function canonicalMount(path: string, homeRoot: string): string {
  const expanded = path === "~" ? homeRoot
    : path.startsWith("~/") || path.startsWith("~\\") ? homeRoot + "/" + path.slice(2)
    : path;
  const segs = normalizePath(expanded).split("/").filter((s) => s !== "" && s !== ".");
  return expanded.startsWith("/") ? "/" + segs.join("/") : segs.join("/");
}

/**
 * Why a host mount path is unsafe, or null. Unlike pathProblem() this accepts absolute and "~" paths:
 * mounts are host paths deliberately bind-mounted into containers at the same absolute path.
 */
export function mountProblem(
  path: string,
  // `process` does not exist in the browser, where validateGraph also runs.
  home: string = mountHome(),
): string | null {
  if (typeof path !== "string" || path.trim() === "") return "is empty";
  if (path.includes("\0")) return "contains a NUL character";
  if (!path.startsWith("/") && !path.startsWith("~")) return "must be absolute or start with ~";
  if (path.split(/[\\/]/).includes("..")) return 'contains a ".." segment';
  const homeRoot = mountHome(home);
  const normalized = canonicalMount(path, homeRoot);
  if (normalized === "/" || normalized === homeRoot) return "is the home directory or filesystem root";
  for (const dir of PROTECTED_MOUNT_DIRS) {
    if (normalized === dir) return `is the protected system directory "${dir}"`;
    // A parent of a protected directory would expose it (e.g. mounting "/" or "/us").
    if (dir.startsWith(normalized + "/")) return `is a parent of the protected system directory "${dir}"`;
  }
  // Children of a protected directory are usually fine (/etc/hosts, /var/log/app), but a subtree
  // that holds secrets or kernel data must not be mounted at any depth.
  for (const dir of PROTECTED_MOUNT_SUBTREES) {
    if (insideOrEqual(dir, normalized)) return `is inside the protected directory "${dir}"`;
    // A parent of it would expose the same subtree (e.g. "/etc/ssl" exposes "/etc/ssl/private").
    if (dir.startsWith(normalized + "/")) return `is a parent of the protected directory "${dir}"`;
  }
  for (const seg of PROTECTED_HOME_SUBTREES) {
    const dir = `${homeRoot}/${seg}`;
    if (insideOrEqual(dir, normalized)) return `is inside the protected home directory "~/${seg}"`;
    if (dir.startsWith(normalized + "/")) return `is a parent of the protected home directory "~/${seg}"`;
  }
  // GRAPHVIEW_CONFIG_DIR may point the credentials outside ~/.config (tests, custom installs).
  // Both the directory itself and any parent of it would expose the credentials.
  const configDir = typeof process !== "undefined" ? process.env.GRAPHVIEW_CONFIG_DIR : undefined;
  if (configDir) {
    const cfg = canonicalMount(configDir, homeRoot);
    if (insideOrEqual(cfg, normalized) || cfg.startsWith(normalized + "/"))
      return "is Graphview's config directory or a parent of it";
  }
  return null;
}

/** Validate the mounts field of a node; returns errors in the same style as checkShape. */
function checkMounts(value: unknown, w: string, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push(`${w}: mounts must be an array`);
    return;
  }
  if (value.length > 10) errors.push(`${w}: mounts must have at most 10 entries`);
  const home = mountHome();
  const byPath = new Map<string, NodeMount>();
  for (const [i, raw] of value.entries()) {
    const at = `${w}: mounts[${i}]`;
    if (!isObj(raw)) { errors.push(`${at} must be an object`); continue; }
    const problem = typeof raw.path === "string" ? mountProblem(raw.path) : "is empty";
    if (problem) errors.push(`${at}.path ${problem}`);
    if (raw.mode !== "ro" && raw.mode !== "rw") errors.push(`${at}.mode must be "ro" or "rw"`);
    if (typeof raw.why !== "string" || raw.why.trim().length < 8 || !raw.why.trim().includes(" "))
      errors.push(`${at}.why must be a non-empty sentence (at least 8 characters with a space)`);
    for (const k of Object.keys(raw)) if (k !== "path" && k !== "mode" && k !== "why") errors.push(`${at}: unknown field "${k}" in mount`);
    if (typeof raw.path === "string" && !problem) {
      const canonical = canonicalMount(raw.path, home);
      if (byPath.has(canonical)) errors.push(`${w}: duplicate mount path "${canonical}"`);
      else byPath.set(canonical, raw as unknown as NodeMount);
    }
  }
  // A parent mount may only widen access if every descendant mount is at least as permissive.
  for (const [path, m] of byPath) {
    for (const [other, om] of byPath) {
      if (path === other) continue;
      if (other.startsWith(path + "/") && m.mode !== om.mode)
        errors.push(`${w}: mount "${path}" is a parent of "${other}" but they have different modes`);
    }
  }
}

// ---- egress hosts --------------------------------------------------------
/**
 * True when a resolver would read the whole host as an IPv4 address: a strict dotted quad, or any
 * inet_aton form (integer, octal, hex or abbreviated), like 2130706433, 0177.0.0.1, 0x7f.1 or 127.1.
 * Every label being a number covers all of them, and a numeric-only name is never a real hostname.
 */
const isIpLiteral = (host: string): boolean => host.split(".").every((l) => /^(?:0x[0-9a-f]+|\d+)$/.test(l));

/**
 * Canonical form of an egress host entry: lowercase `host`, `host:port`, `*.host` or
 * `*.host:port`, or null when invalid. No port means both 80 and 443. Rejects schemes,
 * userinfo, paths, whitespace, bare or non-leading wildcards, IP literals and localhost.
 * Shared with lanes.ts so a hand-edited graph is aggregated by the same grammar.
 */
export function normalizeEgressHost(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.toLowerCase();
  if (s !== s.trim() || /\s/.test(s)) return null;
  if (/[/@[\]?#\\]/.test(s)) return null;
  let hostPart = s;
  let port: number | undefined;
  const colon = s.indexOf(":");
  if (colon !== -1) {
    if (s.indexOf(":", colon + 1) !== -1) return null; // IPv6 literal or extra colon
    hostPart = s.slice(0, colon);
    const portStr = s.slice(colon + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    port = Number(portStr);
    if (port < 1 || port > 65535) return null;
  }
  let wildcard = false;
  if (hostPart.startsWith("*.")) {
    wildcard = true;
    hostPart = hostPart.slice(2);
  } else if (hostPart.includes("*")) return null;
  if (!hostPart || hostPart.length > 253) return null;
  for (const label of hostPart.split(".")) {
    if (label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label)) return null;
  }
  if (isIpLiteral(hostPart)) return null;
  if (hostPart === "localhost" || hostPart.endsWith(".localhost")) return null;
  return `${wildcard ? "*." : ""}${hostPart}${port !== undefined ? `:${port}` : ""}`;
}

/** Validate the egress field of a node; returns errors in the same style as checkShape. */
function checkEgress(value: unknown, w: string, errors: string[]): void {
  const at = `${w}: egress`;
  if (!isObj(value)) {
    errors.push(`${at} must be an object`);
    return;
  }
  for (const k of Object.keys(value)) if (k !== "mode" && k !== "hosts" && k !== "why") errors.push(`${at}: unknown field "${k}"`);
  if (value.mode !== "open" && value.mode !== "offline" && value.mode !== "allowlist") {
    errors.push(`${at}.mode must be "open", "offline" or "allowlist"`);
    return;
  }
  if (value.mode !== "allowlist") {
    if (value.hosts !== undefined) errors.push(`${at}.hosts is only allowed with mode "allowlist"`);
    if (value.why !== undefined) errors.push(`${at}.why is only allowed with mode "allowlist"`);
    return;
  }
  if (!Array.isArray(value.hosts)) errors.push(`${at}.hosts must be an array`);
  else {
    if (value.hosts.length === 0) errors.push(`${at}.hosts must have at least one entry`);
    if (value.hosts.length > 20) errors.push(`${at}.hosts must have at most 20 entries`);
    const seen = new Set<string>();
    for (const [i, h] of value.hosts.entries()) {
      const norm = normalizeEgressHost(h);
      if (norm === null)
        errors.push(`${at}.hosts[${i}] must be a host, host:port or *.host wildcard (no scheme, path or IP address)`);
      else if (seen.has(norm)) errors.push(`${at}.hosts[${i}] duplicates "${norm}" after normalisation`);
      else seen.add(norm);
    }
  }
  if (typeof value.why !== "string" || value.why.trim().length < 8 || !value.why.trim().includes(" "))
    errors.push(`${at}.why must be a non-empty sentence (at least 8 characters with a space)`);
}

/** Why a service seed is not a literal file path, or null. Existence is checked when the lane starts. */
function seedProblem(p: string): string | null {
  if (!isLiteral(p)) return "must be a literal file path, not a glob";
  const last = p.split(/[\\/]/).at(-1) ?? "";
  if (last === "" || last === "." || last === "..") return "must name a file, not a directory";
  return null;
}

/** Validate the graph-level services field; returns errors in the same style as checkShape. */
function checkServices(value: unknown, errors: string[]): void {
  if (!Array.isArray(value)) {
    errors.push("services must be an array");
    return;
  }
  if (value.length > 2) errors.push("services must have at most 2 entries");
  const kinds = new Set<string>();
  for (const [i, raw] of value.entries()) {
    const at = `services[${i}]`;
    if (!isObj(raw)) { errors.push(`${at} must be an object`); continue; }
    if (raw.kind !== "postgres" && raw.kind !== "redis") errors.push(`${at}.kind must be "postgres" or "redis"`);
    else if (kinds.has(raw.kind)) errors.push(`services: duplicate service kind "${raw.kind}"`);
    else kinds.add(raw.kind);
    if (raw.seed !== undefined) {
      if (typeof raw.seed !== "string") errors.push(`${at}.seed must be a string`);
      else {
        const problem = pathProblem(raw.seed) ?? seedProblem(raw.seed);
        if (problem) errors.push(`${at}.seed ${problem}`);
        else if (raw.kind === "postgres" && !raw.seed.endsWith(".sql")) errors.push(`${at}.seed must end with .sql for postgres`);
      }
    }
    for (const k of Object.keys(raw)) if (k !== "kind" && k !== "seed") errors.push(`${at}: unknown field "${k}" in service`);
  }
}

// ---- shape ---------------------------------------------------------------
const KIND_FIELDS = ["join", "condition", "fanout", "subgraph"] as const;

/** Node fields that no longer exist. New proposals using them are rejected; old graph.json files are cleaned by loadGraph. */
export const REMOVED_NODE_FIELDS = ["command", "timeoutSec", "maxAttempts", "review", "milestone"] as const;
const REMOVED_HINT = "limits and command execution are not part of the graph (limits live in the global Run settings)";
/** Command-based routing fields: removed from nodes, edges and condition routes. loadGraph keeps them for display. */
const REMOVED_ROUTE_FIELDS = ["exitCodes", "match"] as const;

/**
 * Names that only belong to the global Run settings. None may appear on a graph or a node; the engine
 * ignores them there and reads runSettings() instead. `resumeDelays` is the old name of `resumeDelaysMs`.
 */
export const GLOBAL_ONLY_FIELDS: readonly string[] = [...RUN_SETTINGS_KEYS, "resumeDelays"];

/** Reject global Run-setting fields on `o`. `handled` names fields with a more specific error already. */
function checkNoRunSettings(o: Record<string, unknown>, where: string, errors: string[], handled: readonly string[] = []): void {
  for (const k of GLOBAL_ONLY_FIELDS)
    if (!handled.includes(k) && o[k] !== undefined)
      errors.push(`${where}: "${k}" is a global Run setting and cannot be set here (set it in Settings → Run)`);
}

export function checkShape(g: unknown, errors: string[], opts: ValidateOptions = {}): g is Graph {
  if (!isObj(g)) {
    errors.push("graph must be an object");
    return false;
  }
  const n0 = errors.length;
  if (typeof g.name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(g.name)) errors.push("name must be a simple identifier (letters, digits, - _)");
  if (typeof g.goal !== "string") errors.push("goal must be a string");
  if (!Number.isInteger(g.version) || (g.version as number) < 1) errors.push("version must be a positive integer");
  if (g.defaultModel !== undefined && typeof g.defaultModel !== "string") errors.push("defaultModel must be a string");
  if (g.parallelCap !== undefined) errors.push(`parallelCap was removed: ${REMOVED_HINT}`);
  if (g.services !== undefined) checkServices(g.services, errors);
  checkNoRunSettings(g, "graph", errors, ["parallelCap"]);
  if (g.extensions !== undefined) {
    if (!Array.isArray(g.extensions)) errors.push("extensions must be an array");
    else {
      const ids = new Set<string>();
      g.extensions.forEach((e: unknown, i: number) => {
        if (!isObj(e) || typeof e.id !== "string" || !EXTENSION_ID_RE.test(e.id) || typeof e.version !== "string" || typeof e.digest !== "string")
          errors.push(`extensions[${i}] must be {id, version, digest} with a valid id`);
        else if (ids.has(e.id)) errors.push(`extensions[${i}]: duplicate extension id "${e.id}"`);
        else ids.add(e.id);
      });
    }
  }
  if (!Array.isArray(g.nodes)) errors.push("nodes must be an array");
  else
    g.nodes.forEach((n: unknown, i: number) => {
      const at = `nodes[${i}]`;
      if (!isObj(n)) return void errors.push(`${at} must be an object`);
      const w = typeof n.id === "string" ? `node "${n.id}"` : at;
      if (typeof n.id !== "string" || !NODE_ID_RE.test(n.id))
        errors.push(`${w}: node id must match ^[a-z0-9][a-z0-9-]{0,62}$ (lowercase letters, digits and hyphens)`);
      if (typeof n.title !== "string" || !n.title.trim()) errors.push(`${w}: title must be a non-empty string`);
      if (typeof n.prompt !== "string" || (((n.kind ?? "agent") === "agent") && !n.prompt.trim())) errors.push(`${w}: prompt must be a string`);
      if (n.model !== undefined && typeof n.model !== "string") errors.push(`${w}: model must be a string`);

      for (const f of REMOVED_NODE_FIELDS)
        if (n[f] !== undefined)
          errors.push(f === "milestone"
            ? `${w}: "milestone" was removed: a milestone has no options (it reviews the whole graph branch and opens the graph PR)`
            : `${w}: "${f}" was removed: ${REMOVED_HINT}`);
      checkNoRunSettings(n, w, errors, REMOVED_NODE_FIELDS);
      for (const f of REMOVED_ROUTE_FIELDS)
        if (n[f] !== undefined) errors.push(`${w}: "${f}" was removed: ${REMOVED_HINT}`);

      // isolation and mounts
      if (n.isolation !== undefined) {
        if (n.isolation !== "container" && n.isolation !== "host")
          errors.push(`${w}: isolation must be "container" or "host"`);
      }
      if (n.mounts !== undefined) checkMounts(n.mounts, w, errors);
      if (n.egress !== undefined) checkEgress(n.egress, w, errors);

      // kind and per-kind fields
      const kindId = (n.kind ?? "agent") as string;
      let kind: NodeKind = "agent";
      if (isExtKind(kindId)) {
        const def = opts.kinds?.get(kindId);
        if (def) kind = def.base;
        else errors.push(`${w}: kind "${kindId}" is not an installed extension kind`);
      } else if (n.kind !== undefined) {
        if (n.kind !== "agent" && n.kind !== "join" && n.kind !== "milestone" && n.kind !== "condition" && n.kind !== "fanout" && n.kind !== "subgraph")
          errors.push(`${w}: kind must be one of "agent", "condition", "join", "milestone", "fanout", "subgraph"${n.kind === "command" ? " (command nodes were removed)" : ""}`);
        else kind = n.kind;
      }
      // Options are only meaningful for a known extension kind.
      if (n.config !== undefined) {
        if (!isObj(n.config)) errors.push(`${w}: config must be an object`);
        else if (!isExtKind(kindId)) errors.push(`${w}: config is only allowed on extension kinds`);
        else if (JSON.stringify(n.config).length > EXTENSION_CONFIG_MAX_CHARS) errors.push(`${w}: config must be at most 8 KB serialized`);
        else {
          const def = opts.kinds?.get(kindId);
          if (def && def.configSchema === undefined && Object.keys(n.config).length)
            errors.push(`${w}: kind "${kindId}" does not accept config`);
          if (def?.configSchema) for (const e of validateConfigValue(def.configSchema, n.config)) errors.push(`${w}: ${e}`);
        }
      }
      // Fields that belong to exactly one kind are errors on every other kind.
      const owner: Record<string, NodeKind> = { join: "join", condition: "condition", fanout: "fanout", subgraph: "subgraph" };
      for (const f of KIND_FIELDS) {
        if (n[f] === undefined) continue;
        if (kind !== owner[f]) errors.push(`${w}: "${f}" is only allowed on ${owner[f]} nodes (kind is "${kindId}")`);
      }
      if (n.model !== undefined && (kind === "milestone" || kind === "fanout")) errors.push(`${w}: model is not allowed on ${kind} nodes`);
      if (n.model !== undefined && kind === "subgraph") errors.push(`${w}: model is not allowed on subgraph nodes`);
      if (n.isolation !== undefined && kind !== "agent")
        errors.push(`${w}: isolation is only allowed on agent nodes (kind is "${kindId}")`);
      if (n.mounts !== undefined && kind !== "agent" && kind !== "join")
        errors.push(`${w}: mounts are only allowed on agent and join nodes (kind is "${kindId}")`);
      if (n.egress !== undefined && kind !== "agent" && kind !== "join")
        errors.push(`${w}: egress is only allowed on agent and join nodes (kind is "${kind}")`);
      if (n.egress !== undefined && n.isolation === "host" && isObj(n.egress) && n.egress.mode !== undefined && n.egress.mode !== "open")
        errors.push(`${w}: egress is only enforceable in containers; remove it or use container isolation`);
      if (n.skills !== undefined) {
        if (kind !== "agent" && kind !== "join") errors.push(`${w}: skills are only allowed on agent and join nodes (kind is "${kindId}")`);
        if (!Array.isArray(n.skills) || n.skills.length > 20 || n.skills.some((s: unknown) => typeof s !== "string" || !SKILL_NAME_RE.test(s))) {
          errors.push(`${w}: skills must be an array of at most 20 skill names matching ^[a-z0-9][a-z0-9-]{0,63}$`);
        } else if (new Set(n.skills).size !== n.skills.length) {
          errors.push(`${w}: skills must not contain duplicates`);
        }
      }

      if (kind === "join") {
        const j = n.join;
        if (j !== undefined && !isObj(j)) errors.push(`${w}: join must be an object`);
        else if (j !== undefined) {
          if (j.mode !== "merge-all" && j.mode !== "pick-one" && j.mode !== "reduce")
            errors.push(`${w}: join.mode must be "merge-all", "pick-one" or "reduce"`);
          if (j.pickBy !== undefined && j.pickBy !== "agent" && j.pickBy !== "user")
            errors.push(`${w}: join.pickBy must be "agent" or "user"`);
          if (j.criteria !== undefined && typeof j.criteria !== "string") errors.push(`${w}: join.criteria must be a string`);
          if (j.mode === "pick-one" && j.pickBy === undefined)
            errors.push(`${w}: join.pickBy is required when join.mode is "pick-one"`);
          if (j.mode === "merge-all" && j.pickBy !== undefined)
            errors.push(`${w}: join.pickBy is forbidden when join.mode is "merge-all"`);
          if (j.mode === "reduce" && (j.pickBy !== undefined || j.criteria !== undefined))
            errors.push(`${w}: join.pickBy and join.criteria are forbidden when join.mode is "reduce"`);
          if (j.pickBy === "agent" && (j.criteria === undefined || (typeof j.criteria === "string" && !j.criteria.trim())))
            errors.push(`${w}: join.criteria is required when join.pickBy is "agent"`);
          if (j.pickBy === "user" && j.criteria !== undefined)
            errors.push(`${w}: join.criteria is only allowed when join.pickBy is "agent"`);
        }
      }
      if (kind === "fanout") {
        const f = n.fanout;
        if (f === undefined) errors.push(`${w}: fanout is required on fanout nodes`);
        else if (!isObj(f)) errors.push(`${w}: fanout must be an object`);
        else {
          if (typeof f.listFile !== "string" || !f.listFile.trim()) errors.push(`${w}: fanout.listFile must be a non-empty string`);
          else { const pr = pathProblem(f.listFile); if (pr) errors.push(`${w}: fanout.listFile "${f.listFile}" ${pr}`); }
          if (f.keyBy !== undefined && (typeof f.keyBy !== "string" || !f.keyBy.trim()))
            errors.push(`${w}: fanout.keyBy must be a non-empty string`);
          for (const k of Object.keys(f)) if (k !== "listFile" && k !== "keyBy") errors.push(`${w}: unknown field "${k}" in fanout`);
        }
      }
      if (!isObj(n.input) || !Array.isArray(n.input.files) || !n.input.files.every((f) => typeof f === "string"))
        errors.push(`${w}: input.files must be an array of strings`);
      else for (const f of n.input.files as string[]) { const pr = pathProblem(f); if (pr) errors.push(`${w}: input path "${f}" ${pr}`); }
      if (!isObj(n.output) || !Array.isArray(n.output.files) || !n.output.files.every((f) => typeof f === "string"))
        errors.push(`${w}: output.files must be an array of strings`);
      else {
        const noOutputs = n.output.files.length === 0;
        if (noOutputs && kind === "agent")
          errors.push(`${w}: must declare at least one output file`);
        if (kind === "milestone" && !noOutputs)
          errors.push(`${w}: milestone output.files must be []`);
        if (kind === "fanout" && !noOutputs)
          errors.push(`${w}: fanout output.files must be []`);
        for (const f of n.output.files as string[]) { const pr = pathProblem(f, "output"); if (pr) errors.push(`${w}: output path "${f}" ${pr}`); }
        if (n.output.summary !== true) errors.push(`${w}: output.summary must be true`);
        if (n.output.check != null && typeof n.output.check !== "string") errors.push(`${w}: output.check must be a string or null`);
        if (n.output.check != null && kind === "condition") errors.push(`${w}: output.check is not allowed on condition nodes`);
        if (n.output.check != null && kind === "fanout") errors.push(`${w}: output.check is not allowed on fanout nodes`);
        if (n.output.check != null && kind === "subgraph") errors.push(`${w}: output.check is not allowed on subgraph nodes`);
        if (kind === "condition" && !noOutputs) errors.push(`${w}: condition output.files must be []`);
      }
      if (kind === "condition") {
        const c = n.condition;
        if (c === undefined) errors.push(`${w}: condition is required on condition nodes`);
        else if (!isObj(c)) errors.push(`${w}: condition must be an object`);
        else {
          if (!Array.isArray(c.routes)) errors.push(`${w}: condition.routes must be an array`);
          else if (c.routes.length < 2) errors.push(`${w}: condition.routes must have at least 2 routes`);
          else {
            const names = new Set<string>();
            for (const [i, r] of (c.routes as unknown[]).entries()) {
              const at = `${w}: condition.routes[${i}]`;
              if (!isObj(r)) { errors.push(`${at} must be an object`); continue; }
              if (typeof r.name !== "string" || !ROUTE_NAME_RE.test(r.name))
                errors.push(`${at}.name must match ^[a-z0-9][a-z0-9-]{0,31}$`);
              else if (names.has(r.name)) errors.push(`${w}: duplicate route name "${r.name}"`);
              else names.add(r.name);
              if (typeof r.description !== "string") errors.push(`${at}.description must be a string`);
              for (const k of Object.keys(r)) {
                if (k === "exitCodes" || k === "match") errors.push(`${at}: "${k}" was removed: a condition's route is chosen by the agent, not by a command`);
                else if (k !== "name" && k !== "description") errors.push(`${at}: unknown field "${k}" in route`);
              }
            }
          }
          if (c.default !== undefined) {
            if (typeof c.default !== "string") errors.push(`${w}: condition.default must be a string`);
            else if (Array.isArray(c.routes) && !(c.routes as unknown[]).some((r) => isObj(r) && r.name === c.default))
              errors.push(`${w}: condition.default "${c.default}" does not name one of its routes`);
          }
          for (const k of Object.keys(c)) if (k !== "routes" && k !== "default") errors.push(`${w}: unknown field "${k}" in condition`);
        }
      }
      if (kind === "subgraph") {
        const s = n.subgraph;
        if (s === undefined) errors.push(`${w}: subgraph is required on subgraph nodes`);
        else if (!isObj(s)) errors.push(`${w}: subgraph must be an object`);
        else {
          if (!isObj(s.graph)) errors.push(`${w}: subgraph.graph must be a graph object`);
          if (!Array.isArray(s.exits) || s.exits.length === 0) errors.push(`${w}: subgraph.exits must be a non-empty array`);
          else s.exits.forEach((x: unknown, i: number) => {
            if (!isObj(x) || typeof x.node !== "string" || (x.route !== undefined && typeof x.route !== "string"))
              errors.push(`${w}: subgraph.exits[${i}] must be { node, route? } with string node`);
            else for (const k of Object.keys(x)) if (k !== "node" && k !== "route") errors.push(`${w}: subgraph.exits[${i}]: unknown field "${k}"`);
          });
        }
      }
    });
  if (!Array.isArray(g.edges)) errors.push("edges must be an array");
  else
    g.edges.forEach((e: unknown, i: number) => {
      if (!isObj(e) || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.label !== "string")
        errors.push(`edges[${i}] must have string from, to and label`);
      else {
        if (e.fork !== undefined && typeof e.fork !== "boolean")
          errors.push(`edges[${i}]: fork must be a boolean`);
        if (e.route !== undefined && typeof e.route !== "string")
          errors.push(`edge ${e.from} → ${e.to}: route must be a string`);
        for (const f of REMOVED_ROUTE_FIELDS)
          if ((e as Record<string, unknown>)[f] !== undefined)
            errors.push(`edge ${e.from} → ${e.to}: "${f}" was removed: ${REMOVED_HINT}`);
      }
    });
  return errors.length === n0;
}

function branchMembers(spaces: Record<string, string>, g: Graph): Array<[string, string[]]> {
  const m = new Map<string, string[]>();
  for (const n of g.nodes) {
    const w = spaces[n.id];
    if (w === "main") continue;
    if (!m.has(w)) m.set(w, []);
    m.get(w)!.push(n.id);
  }
  return [...m];
}

// ---- fanout groups --------------------------------------------------------
/** Any placeholder spelling, spaced or not: "{{index}}" and "{{ index }}". */
const PLACEHOLDER_RE = /\{\{\s*([a-z]+)\s*\}\}/g;

/** Placeholder names in a string, with the exact spelling used. */
function placeholders(s: string): Array<{ raw: string; name: string }> {
  return [...s.matchAll(PLACEHOLDER_RE)].map((m) => ({ raw: m[0], name: m[1]! }));
}

/** Does a path/title/prompt use a placeholder a fanout instance substitutes? */
function hasFanoutPlaceholder(s: string): boolean {
  return placeholders(s).some((p) => p.name === "index" || p.name === "key");
}

/** Every location in the graph whose text contains "{{item}}" in any spelling (never substituted). */
function itemTemplateUses(v: unknown, at = "graph", out: string[] = []): string[] {
  if (typeof v === "string") { if (placeholders(v).some((p) => p.name === "item")) out.push(at); }
  else if (Array.isArray(v)) v.forEach((x, i) => itemTemplateUses(x, `${at}[${i}]`, out));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) itemTemplateUses(x, `${at}.${k}`, out);
  return out;
}

/** Every index/key placeholder in the graph, with its location and exact spelling. */
function fanoutPlaceholderUses(v: unknown, at = "graph", out: Array<{ at: string; raw: string; name: string }> = []): Array<{ at: string; raw: string; name: string }> {
  if (typeof v === "string") {
    for (const p of placeholders(v)) if (p.name === "index" || p.name === "key") out.push({ at, ...p });
  } else if (Array.isArray(v)) v.forEach((x, i) => fanoutPlaceholderUses(x, `${at}[${i}]`, out));
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) fanoutPlaceholderUses(x, `${at}.${k}`, out);
  return out;
}

/**
 * Structural rules of a fanout group (v1): producer → fanout → body (agents only, DAG, one exit
 * set) → reduce join. Also enforces the placeholder rules. Adds errors, never throws.
 */
function checkFanoutGroups(g: Graph, parents: Map<string, string[]>, byId: Map<string, GraphNode>, isBack: Set<GraphEdge>, errors: string[]): void {
  const fanouts = g.nodes.filter((n) => nodeKind(n) === "fanout");
  const reduces = g.nodes.filter((n) => nodeKind(n) === "join" && n.join?.mode === "reduce");
  const reduceIds = new Set(reduces.map((r) => r.id));
  const outEdges = new Map<string, GraphEdge[]>(g.nodes.map((n) => [n.id, []]));
  const inEdges = new Map<string, GraphEdge[]>(g.nodes.map((n) => [n.id, []]));
  for (const e of g.edges) { outEdges.get(e.from)?.push(e); inEdges.get(e.to)?.push(e); }
  const reduceOwner = new Map<string, string>(); // reduce id -> fanout id
  const allBody = new Set<string>();

  for (const f of fanouts) {
    const ins = inEdges.get(f.id) ?? [];
    const outs = outEdges.get(f.id) ?? [];
    const producer = ins.length === 1 ? byId.get(ins[0]!.from) : undefined;
    if (ins.length !== 1) errors.push(`node "${f.id}": a fanout must have exactly one incoming edge (from its producer); it has ${ins.length}`);
    else {
      if (ins[0]!.fork === true || ins[0]!.route !== undefined) errors.push(`edge ${ins[0]!.from} → ${f.id}: a fanout's incoming edge must be a plain edge`);
      if (!producer || nodeKind(producer) !== "agent") errors.push(`node "${f.id}": a fanout's producer must be an agent node`);
    }
    if (outs.length !== 1) errors.push(`node "${f.id}": a fanout must have exactly one outgoing edge (to its body entry); it has ${outs.length}`);
    else {
      const e = outs[0]!;
      if (e.fork === true || e.route !== undefined) errors.push(`edge ${f.id} → ${e.to}: a fanout's outgoing edge must be a plain edge`);
      const entry = byId.get(e.to);
      if (!entry || nodeKind(entry) !== "agent") errors.push(`node "${f.id}": a fanout's body entry must be an agent node`);
    }
    const listFile = f.fanout?.listFile;
    if (listFile && producer && !producer.output.files.some((o) => covers(o, listFile)))
      errors.push(`node "${f.id}": fanout.listFile "${listFile}" is not produced by its producer "${producer.id}"`);

    const entry = outs.length === 1 ? outs[0]!.to : undefined;
    if (!entry || reduceIds.has(entry)) continue;
    // The body is everything reachable from the entry before a reduce join: the isolation,
    // mount and kind rules apply to side nodes too, not only nodes on a path to the reduce.
    const body = new Set<string>();
    const stack = [entry];
    while (stack.length) {
      const id = stack.pop()!;
      if (body.has(id) || reduceIds.has(id)) continue;
      body.add(id);
      for (const e of outEdges.get(id) ?? []) stack.push(e.to);
    }
    const targets = new Set<string>();
    for (const id of body) for (const e of outEdges.get(id) ?? [])
      if (!body.has(e.to) && reduceIds.has(e.to)) targets.add(e.to);
    for (const id of body) {
      const n = byId.get(id)!;
      if (nodeKind(n) !== "agent") errors.push(`node "${id}": a fanout body may only contain agent nodes (kind is "${nodeKind(n)}")`);
      if (effectiveIsolation(n) !== "container") errors.push(`node "${id}": fanout body nodes must be container-isolated`);
      if ((n.mounts ?? []).some((m) => m.mode === "rw")) errors.push(`node "${id}": fanout body nodes may not have rw mounts`);
      allBody.add(id);
    }
    // The fanout is the only way into the body; anything else entering it runs outside the instances.
    for (const id of body) for (const p of parents.get(id) ?? [])
      if (!body.has(p) && p !== f.id)
        errors.push(`node "${id}": a fanout body node may only be entered from the fanout or another body node (parent "${p}")`);
    for (const e of isBack) if (body.has(e.from) || body.has(e.to)) errors.push(`edge ${e.from} → ${e.to}: a fanout body may not contain a loop`);

    for (const id of body) for (const e of outEdges.get(id) ?? []) {
      if (body.has(e.to) || reduceIds.has(e.to)) continue;
      errors.push(`node "${id}": a fanout body may only lead to its reduce join (it leads to "${e.to}")`);
    }
    const exits = [...body].filter((id) => !(outEdges.get(id) ?? []).some((e) => body.has(e.to)));
    if (targets.size !== 1) errors.push(`node "${f.id}": the fanout body must feed exactly one reduce join; it feeds ${targets.size}`);
    const reduceId = [...targets][0];
    if (!reduceId) continue;
    if (reduceOwner.has(reduceId)) errors.push(`node "${reduceId}": a reduce join may only belong to one fanout group ("${reduceOwner.get(reduceId)}" and "${f.id}")`);
    else reduceOwner.set(reduceId, f.id);
    const reduceParents = new Set(parents.get(reduceId) ?? []);
    for (const x of exits) if (!reduceParents.has(x)) errors.push(`node "${reduceId}": body exit "${x}" does not feed the reduce join`);
    for (const p of reduceParents) if (!exits.includes(p)) errors.push(`node "${reduceId}": parent "${p}" is not an exit of the fanout body`);
    for (const x of exits) {
      const n = byId.get(x)!;
      for (const file of n.output.files) if (!hasFanoutPlaceholder(file))
        errors.push(`node "${x}": a fanout body exit output "${file}" must contain {{index}} or {{key}} so instances do not write the same file`);
    }
  }
  for (const r of reduces) if (!reduceOwner.has(r.id)) errors.push(`node "${r.id}": a reduce join must be fed by exactly one fanout group`);

  // Placeholders outside a context an instance templates would never be substituted. Walk every
  // string in the graph, not just the fields the engine happens to template today.
  const substitutable = new Set<string>();
  substitutable.add("graph.goal"); // user-facing prose, not templated
  g.nodes.forEach((n, i) => {
    // A reduce sits in the body's lane and declares the per-instance files it consumes.
    if (nodeKind(n) === "join" && n.join?.mode === "reduce")
      n.input.files.forEach((_, j) => substitutable.add(`graph.nodes[${i}].input.files[${j}]`));
    if (!allBody.has(n.id)) return;
    substitutable.add(`graph.nodes[${i}].title`);
    substitutable.add(`graph.nodes[${i}].prompt`);
    n.input.files.forEach((_, j) => substitutable.add(`graph.nodes[${i}].input.files[${j}]`));
    n.output.files.forEach((_, j) => substitutable.add(`graph.nodes[${i}].output.files[${j}]`));
    if (n.output.check != null) substitutable.add(`graph.nodes[${i}].output.check`);
  });
  for (const u of fanoutPlaceholderUses(g)) {
    // Only the canonical spelling is substituted; "{{ index }}" would land verbatim.
    if (u.raw !== `{{${u.name}}}`)
      errors.push(`"${u.raw}" is not substituted; write {{${u.name}}} with no spaces (${u.at})`);
    else if (!substitutable.has(u.at))
      errors.push(`"{{index}}" and "{{key}}" are only allowed in a fanout body's title, prompt, input.files, output.files and output.check, a reduce's input.files, or the graph goal (${u.at})`);
  }
}

// ---- graph rules ---------------------------------------------------------
function validateGraphBase(input: unknown, opts: ValidateOptions = {}): ValidationResult {
  const errors: string[] = [];
  if (!checkShape(input, errors, opts)) return { ok: false, errors };
  const g = input;
  const kinds = opts.kinds;

  // Services run as lane sidecars on a private network: host nodes cannot reach them.
  if (g.services?.length) {
    const workers = g.nodes.filter((n) => (n.kind ?? "agent") === "agent" || n.kind === "join");
    const host = workers.filter((n) => effectiveIsolation(n) === "host");
    if (host.length) errors.push(`services are not available to host nodes: ${host.map((n) => `"${n.id}"`).join(", ")} must run in a container`);
    if (!workers.some((n) => effectiveIsolation(n) === "container")) errors.push("services require at least one container agent or join node");
  }

  const ids = new Set<string>();
  for (const n of g.nodes) {
    if (ids.has(n.id)) errors.push(`duplicate node id "${n.id}"`);
    ids.add(n.id);
  }

  // duplicate edges (a repeated dependency is never meaningful)
  const seenEdges = new Set<string>();
  for (const e of g.edges) {
    const key = JSON.stringify([e.from, e.to]);
    if (seenEdges.has(key)) errors.push(`duplicate edge ${e.from} → ${e.to}`);
    seenEdges.add(key);
  }

  // dangling edges
  for (const e of g.edges) {
    if (!ids.has(e.from)) errors.push(`edge ${e.from} → ${e.to}: unknown node "${e.from}"`);
    if (!ids.has(e.to)) errors.push(`edge ${e.from} → ${e.to}: unknown node "${e.to}"`);
    if (e.from === e.to) errors.push(`edge ${e.from} → ${e.to}: a node cannot depend on itself`);
  }
  if (errors.length) return { ok: false, errors };

  // cycles: only a condition's route edge may close one (a back edge); everything else must be a DAG
  const back = backEdges(g, kinds);
  const isBack = new Set<GraphEdge>(back);
  const fwd = g.edges.filter((e) => !isBack.has(e));
  const out = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  const indeg = new Map<string, number>(g.nodes.map((n) => [n.id, 0]));
  for (const e of fwd) {
    out.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  const queue = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  let seen = 0;
  const deg = new Map(indeg);
  while (queue.length) {
    const id = queue.pop()!;
    seen++;
    for (const t of out.get(id)!) {
      deg.set(t, deg.get(t)! - 1);
      if (deg.get(t) === 0) queue.push(t);
    }
  }
  if (seen < g.nodes.length) {
    const stuck = [...deg].filter(([, d]) => d > 0).map(([id]) => id);
    errors.push(`cycle detected among: ${stuck.join(", ")}; a loop is only allowed as a condition route edge that points back to an ancestor`);
    return { ok: false, errors };
  }
  for (const e of back) {
    if (e.fork === true) errors.push(`edge ${e.from} → ${e.to}: a back edge may not be a fork edge`);
  }
  if (errors.length) return { ok: false, errors };

  // reachability: ancestors per node
  const parents = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  for (const e of fwd) parents.get(e.to)!.push(e.from);
  const byId = new Map<string, GraphNode>(g.nodes.map((n) => [n.id, n]));
  for (const e of back) {
    if (nodeKind(byId.get(e.from)!) === "subgraph" || nodeKind(byId.get(e.to)!) === "subgraph")
      errors.push(`edge ${e.from} → ${e.to}: a back edge may not start or end on a subgraph node`);
  }
  const ancestors = new Map<string, Set<string>>();
  const anc = (id: string): Set<string> => {
    let s = ancestors.get(id);
    if (s) return s;
    s = new Set();
    ancestors.set(id, s);
    for (const p of parents.get(id)!) {
      s.add(p);
      for (const a of anc(p)) s.add(a);
    }
    return s;
  };
  for (const n of g.nodes) anc(n.id);

  // ---- conditions -------------------------------------------------------
  const conditions = g.nodes.filter((n) => baseKind(n, kinds) === "condition");
  const edgesFrom = new Map<string, GraphEdge[]>(g.nodes.map((n) => [n.id, []]));
  for (const e of g.edges) edgesFrom.get(e.from)!.push(e);
  const routeNamesOf = (n: GraphNode): Set<string> =>
    new Set((n.condition?.routes ?? []).map((r) => r.name));

  for (const c of conditions) {
    const ps = parents.get(c.id)!;
    if (!ps.some((id) => ["agent", "condition", "subgraph"].includes(baseKind(byId.get(id)!, kinds))))
      errors.push(`node "${c.id}": a condition needs an incoming edge from an agent, another condition or a subgraph`);
    const names = routeNamesOf(c);
    const routesAllowed = kindCapabilities(c, kinds).routes;
    for (const e of edgesFrom.get(c.id)!) {
      if (e.fork === true) errors.push(`edge ${e.from} → ${e.to}: an edge leaving a condition may not be a fork edge`);
      if (e.route !== undefined && !routesAllowed)
        errors.push(`edge ${e.from} → ${e.to}: kind "${nodeKind(c)}" does not allow routes`);
      if (e.route === undefined) errors.push(`edge ${e.from} → ${e.to}: an edge leaving condition "${c.id}" must have a route`);
      else if (!names.has(e.route))
        errors.push(`edge ${e.from} → ${e.to}: route "${e.route}" is not one of condition "${c.id}"'s routes; declared routes: ${[...names].join(", ")}`);
    }
  }
  for (const e of g.edges) {
    if (e.route !== undefined && baseKind(byId.get(e.from)!, kinds) !== "condition")
      errors.push(`edge ${e.from} → ${e.to}: route is only allowed on edges leaving a condition node`);
  }

  // ---- fanout groups ----------------------------------------------------
  checkFanoutGroups(g, parents, byId, isBack, errors);
  for (const at of itemTemplateUses(g))
    errors.push(`"{{item}}" is never substituted (${at}); item content is delivered as data in the first message`);

  // ---- fork groups and workspaces ---------------------------------------
  const forkEdges = fwd.filter((e) => e.fork === true);
  const forkEdgeInto = new Map<string, GraphEdge[]>();
  const forkEdgesFrom = new Map<string, GraphEdge[]>();
  for (const e of forkEdges) {
    if (!forkEdgeInto.has(e.to)) forkEdgeInto.set(e.to, []);
    forkEdgeInto.get(e.to)!.push(e);
    if (!forkEdgesFrom.has(e.from)) forkEdgesFrom.set(e.from, []);
    forkEdgesFrom.get(e.from)!.push(e);
  }

  // Branch roots: targets of fork edges.
  for (const [root, es] of forkEdgeInto) {
    const n = byId.get(root)!;
    if (parents.get(root)!.length !== 1 || es.length !== 1)
      errors.push(`node "${root}" is a branch root (target of a fork edge) and must have exactly one incoming edge (that fork edge); it has ${parents.get(root)!.length}`);
    const k = nodeKind(n);
    const base = baseKind(n, kinds);
    if (base !== "agent")
      errors.push(`node "${root}" is a branch root and must be an agent node, not "${k}"`);
    else if (!kindCapabilities(n, kinds).branchRoot)
      errors.push(`node "${root}" is a branch root but kind "${k}" does not allow it`);
    // A branch root cannot itself be a fork edge source of the same group's join etc. (nested forks are fine).
  }
  for (const e of forkEdges) {
    const target = byId.get(e.to)!;
    const k = nodeKind(target);
    const base = baseKind(target, kinds);
    if (base === "join" || base === "milestone")
      errors.push(`fork edge ${e.from} → ${e.to}: a fork edge may not target a ${base} node`);
    if (base === "condition")
      errors.push(`fork edge ${e.from} → ${e.to}: a fork edge may not target a condition node`);
    if (k === "subgraph")
      errors.push(`fork edge ${e.from} → ${e.to}: a fork edge may not target a subgraph node`);
  }
  for (const [source, es] of forkEdgesFrom) {
    if (nodeKind(byId.get(source)!) === "subgraph")
      errors.push(`fork group from node "${source}": a fork edge may not leave a subgraph node`);
    if (es.length < 2)
      errors.push(`fork group from node "${source}" needs at least 2 fork edges; it has ${es.length}`);
    // All fork edges leaving S form one group; snapshot is S's workspace.
    const roots = es.map((e) => e.to);
    if (new Set(roots).size !== roots.length)
      errors.push(`fork group from node "${source}" has duplicate branch roots`);
  }

  // Workspaces: a branch root's workspace is "<source workspace>/<root id>";
  // a join runs in the parent workspace of its parents' branches.
  // Workspace ids are unique, so "<sourceWorkspace>/<root>" identifies both
  // the root and (via its prefix) the workspace the group returns to.
  const pending0 = new Map(indeg);
  const ready0 = [...pending0].filter(([, d]) => d === 0).map(([id]) => id);
  const topo: string[] = [];
  while (ready0.length) {
    const id = ready0.pop()!;
    topo.push(id);
    for (const t of out.get(id)!) {
      pending0.set(t, pending0.get(t)! - 1);
      if (pending0.get(t) === 0) ready0.push(t);
    }
  }
  // A condition lives in its parent's workspace, like any other non-join node.
  const spaces: Record<string, string> = Object.fromEntries(g.nodes.map((n) => [n.id, "main"]));
  const parentWsOf = new Map<string, string>();
  const parentWorkspaceOf = (w: string): string => parentWsOf.get(w) ?? "main";
  for (const id of topo) {
    const n = byId.get(id)!;
    const fe = forkEdgeInto.get(id)?.[0];
    if (fe) {
      const src = fe.from;
      const prefix = spaces[src] === "main" ? src : spaces[src];
      spaces[id] = `${prefix}/${id}`;
      parentWsOf.set(spaces[id], spaces[src]);
      continue;
    }
    const ps = parents.get(id)!;
    if (!ps.length) continue;
    // A reduce join stays in its body's workspace; a fork join returns to the branch parent's.
    if (baseKind(n, kinds) === "join" && n.join?.mode !== "reduce") {
      const w = parentWorkspaceOf(spaces[ps[0]!]);
      if (ps.some((p) => parentWorkspaceOf(spaces[p]) !== w))
        errors.push(`node "${id}": a join's parents must all be branches of the same fork group`);
      spaces[id] = w;
      continue;
    }
    const ws = new Set(ps.map((p) => spaces[p]));
    if (ws.size > 1)
      errors.push(`node "${id}" takes inputs from different workspaces (${[...ws].join(", ")}); only a join can bring branches back`);
    spaces[id] = ws.size === 1 ? ps.map((p) => spaces[p])[0]! : spaces[ps[0]!];
  }

  // Join -> group: a join's parents must be in branches of exactly one group G,
  // every branch of G must feed it, and each group has exactly one join.
  const groupKeyBySource = new Map<string, string>();
  const joins = g.nodes.filter((n) => baseKind(n, kinds) === "join");
  for (const j of joins) {
    if (j.join?.mode === "reduce") continue; // reduce joins belong to a fanout group, checked above
    const ps = parents.get(j.id)!;
    if (!ps.length) {
      errors.push(`node "${j.id}": a join must have parents (branches of a fork group)`);
      continue;
    }
    const sources = new Set<string>();
    for (const p of ps) {
      const ws = spaces[p];
      const owners = [...forkEdgesFrom.entries()]
        .filter(([, es]) => es.some((e) => spaces[e.to] === ws))
        .map(([source]) => source);
      if (!owners.length) {
        errors.push(`node "${j.id}": parent "${p}" is not in a branch of a fork group; a join's parents must all be branches of one fork group`);
      } else {
        // A nested branch belongs to both its own group and the outer group;
        // prefer the group whose parent workspace the join returns to.
        const outer = owners.find((s) => spaces[s] === parentWorkspaceOf(ws)) ?? owners[0]!;
        sources.add(outer);
      }
    }
    if (sources.size > 1)
      errors.push(`node "${j.id}" takes inputs from different fork groups (${[...sources].join(", ")}); a join can bring back exactly one group`);
    if (sources.size === 1) {
      const source = [...sources][0]!;
      if (groupKeyBySource.has(source))
        errors.push(`fork group from node "${source}" has more than one join ("${groupKeyBySource.get(source)}" and "${j.id}"); each fork group needs exactly one join`);
      else groupKeyBySource.set(source, j.id);
    }
  }
  for (const source of forkEdgesFrom.keys()) {
    if (!groupKeyBySource.has(source) && forkEdgesFrom.get(source)!.length >= 2)
      errors.push(`fork group from node "${source}" has no join; every fork group needs exactly one join; add a join node fed by every branch end`);
  }

  // Group membership: every branch (and every node inside it) must feed the group's join.
  if (!errors.length) {
    for (const [source, joinId] of groupKeyBySource) {
      const branches = forkEdgesFrom.get(source)!.map((e) => ({ root: e.to, workspace: spaces[e.to]! }));
      for (const b of branches) {
        if (!anc(joinId).has(b.root))
          errors.push(`fork group from node "${source}": branch "${b.root}" does not feed join "${joinId}"`);
      }
      for (const [w, members] of branchMembers(spaces, g)) {
        const b = branches.find((x) => x.workspace === w);
        if (!b) continue;
        for (const id of members) {
          if (anc(joinId).has(id)) continue;
          errors.push(`node "${id}" is inside branch "${w}" of the fork group from "${source}" but is not an ancestor of join "${joinId}"; every branch node must feed the join`);
        }
      }
    }
    for (const n of g.nodes)
      if (baseKind(n, kinds) === "milestone" && spaces[n.id] !== "main")
        errors.push(`node "${n.id}": a milestone must be in workspace "main" (it is in "${spaces[n.id]}")`);
  }

  // A loop must stay inside one fork scope: every node of its body shares the target's workspace.
  if (!errors.length) {
    for (const e of back) {
      const body = loopBody(g, e, kinds);
      const ws = spaces[e.to];
      const outside = [...new Set([...body, e.from])].filter((id) => spaces[id] !== ws);
      if (outside.length)
        errors.push(`edge ${e.from} → ${e.to}: a loop may not cross a fork/join boundary; ${outside.map((id) => `"${id}"`).join(", ")} sit outside the workspace of "${e.to}"`);
    }
  }

  // every input produced upstream (unchanged)
  for (const n of g.nodes) {
    const upstream = [...anc(n.id)].map((id) => byId.get(id)!);
    for (const f of n.input.files) {
      if (hasFanoutPlaceholder(f)) continue; // substituted per instance; the pattern was already path-checked
      if (!upstream.some((u) => u.output.files.some((o) => covers(o, f))))
        errors.push(`node "${n.id}": input "${f}" is not produced by any upstream node; remove it if it is an existing repo file (no declaration needed), or add an edge from a node that produces it`);
    }
  }

  // Parallel nodes must not write overlapping files. Exception: nodes in
  // different branches of the SAME fork group (at any nesting depth) write
  // separate worktrees and may overlap.
  // branchParent[branchWorkspace] = the parent workspace of that fork group.
  const branchParent = new Map<string, string>();
  for (const source of groupKeyBySource.keys()) {
    const parent = spaces[source]!;
    for (const e of forkEdgesFrom.get(source)!) branchParent.set(spaces[e.to]!, parent);
  }
  /** All branch workspaces containing a node in w (innermost first). */
  const branchChain = (w: string): string[] => {
    const chain: string[] = [];
    let cur = w;
    for (let guard = 0; guard < 100; guard++) {
      const parent = branchParent.get(cur);
      if (parent === undefined) break; // "main" or an unknown workspace
      chain.push(cur);
      cur = parent;
    }
    return chain;
  };
  const mayOverlapAcrossBranches = (wa: string, wb: string): boolean => {
    if (wa === wb || wa === "main" || wb === "main") return false;
    const ca = branchChain(wa), cb = branchChain(wb);
    // If both chains contain branches of the same group, the two nodes are in
    // different branches of that group (wa !== wb) — separate worktrees.
    for (const a of ca) {
      const parent = branchParent.get(a)!;
      if (cb.some((b) => b !== a && branchParent.get(b) === parent)) return true;
    }
    return false;
  };
  for (let i = 0; i < g.nodes.length; i++) {
    for (let j = i + 1; j < g.nodes.length; j++) {
      const a = g.nodes[i]!, b = g.nodes[j]!;
      if (anc(a.id).has(b.id) || anc(b.id).has(a.id)) continue; // ordered, can't run together
      if (mayOverlapAcrossBranches(spaces[a.id] ?? "main", spaces[b.id] ?? "main")) continue;
      for (const fa of a.output.files)
        for (const fb of b.output.files)
          if (overlaps(fa, fb))
            errors.push(`nodes "${a.id}" and "${b.id}" can run in parallel but may both write "${fa}" / "${fb}"; make the outputs more specific so they cannot overlap`);
    }
  }

  return errors.length ? { ok: false, errors } : { ok: true, graph: g };
}

// ---- subgraphs -----------------------------------------------------------
export const MAX_SUBGRAPH_DEPTH = 3;
export const MAX_FLATTENED_NODES = 150;
/** Edge cap after expansion: the entry x exit wiring can multiply one parent edge. */
export const MAX_FLATTENED_EDGES = 1200;
/** Serialized child size cap, bytes (same limit as a library entry). */
export const SUBGRAPH_MAX_BYTES = 256 * 1024;

export interface SubgraphInfo {
  /** Qualified id prefix of every node in this child ("<design id>--"), for display only. */
  prefix: string;
  /** 1 for a subgraph directly in the root graph. */
  depth: number;
  /** Qualified ids of the child's exit ports. */
  exits: string[];
  /** Exact qualified ids of every node in this child (nested descendants included). Membership test, never a prefix. */
  nodes: string[];
}

export interface FlattenedGraph {
  graph: Graph;
  /** Qualified subgraph design id -> metadata (depth, prefix, exit ports). */
  subgraphs: Record<string, SubgraphInfo>;
  /** Cap violations found while expanding; expansion stops once a cap is exceeded. */
  problems: string[];
}

/** A point where an edge can leave a node: a qualified id, and the condition route it carries. */
type OutPort = { id: string; route?: string };

/**
 * Expand every subgraph node inline, qualifying child ids with "<subgraph id>--".
 * The result has no subgraph nodes: parent edges are wired to every entry and every
 * exit to each original target, preserving labels and routes (including an exit's
 * condition route). Returns the metadata map used by the run doc and the view rollup.
 * Node and edge caps are enforced as the graph grows, so a pathological child stops early.
 */
export function flattenGraph(g: Graph): FlattenedGraph {
  const subgraphs: Record<string, SubgraphInfo> = {};
  // Nothing to expand: the caps only apply to expansion, so a plain graph is returned as is.
  if (!g.nodes.some((n) => nodeKind(n) === "subgraph")) return { graph: g, subgraphs, problems: [] };
  const budget = { nodes: 0, edges: 0 };
  const exhausted = () => budget.nodes > MAX_FLATTENED_NODES || budget.edges > MAX_FLATTENED_EDGES;

  // Flatten one level; per design node id, the qualified ids where incoming edges
  // attach (inPorts) and outgoing edges leave (outPorts).
  const flattenInto = (graph: Graph, prefix: string, depth: number): {
    graph: Graph;
    inPorts: Map<string, string[]>;
    outPorts: Map<string, OutPort[]>;
  } => {
    const nodes: GraphNode[] = [];
    const internal: GraphEdge[] = [];
    const inPorts = new Map<string, string[]>();
    const outPorts = new Map<string, OutPort[]>();
    for (const n of graph.nodes) {
      if (exhausted()) break;
      const id = prefix + n.id;
      const spec = nodeKind(n) === "subgraph" ? n.subgraph : undefined;
      if (!spec) {
        nodes.push({ ...n, id });
        budget.nodes++;
        inPorts.set(n.id, [id]);
        outPorts.set(n.id, [{ id }]);
        continue;
      }
      const child = flattenInto(spec.graph, id + "--", depth + 1);
      if (spec.graph.defaultModel !== undefined)
        for (const cn of child.graph.nodes) cn.model ??= spec.graph.defaultModel;
      nodes.push(...child.graph.nodes);
      internal.push(...child.graph.edges);
      // A loop's back edge is not a reason to call its target "not an entry".
      const back = new Set(backEdges(spec.graph));
      const entries = spec.graph.nodes
        .filter((cn) => !spec.graph.edges.some((e) => !back.has(e) && e.to === cn.id))
        .flatMap((cn) => child.inPorts.get(cn.id) ?? []);
      const exits = spec.exits.flatMap((x) =>
        (child.outPorts.get(x.node) ?? []).map((p) => ({ id: p.id, route: x.route ?? p.route })));
      // A root subgraph id can equal a nested subgraph's qualified id: keep the shallowest so the
      // result does not depend on node order (validation rejects the collision too).
      if (!subgraphs[id] || subgraphs[id].depth > depth + 1)
        subgraphs[id] = { prefix: id + "--", depth: depth + 1, exits: [...new Set(exits.map((p) => p.id))], nodes: child.graph.nodes.map((cn) => cn.id) };
      inPorts.set(n.id, entries);
      outPorts.set(n.id, exits);
    }
    const edges: GraphEdge[] = [...internal];
    for (const e of graph.edges) {
      if (exhausted()) break;
      for (const from of outPorts.get(e.from) ?? []) {
        for (const to of inPorts.get(e.to) ?? []) {
          if (exhausted()) break;
          budget.edges++;
          edges.push({ ...e, from: from.id, to, ...(from.route !== undefined ? { route: from.route } : {}) });
        }
        if (exhausted()) break;
      }
    }
    return { graph: { ...graph, nodes, edges }, inPorts, outPorts };
  };

  const flat = flattenInto(g, "", 0);
  const problems: string[] = [];
  if (budget.nodes > MAX_FLATTENED_NODES)
    problems.push(`a graph with subgraphs may expand to at most ${MAX_FLATTENED_NODES} nodes; expansion stopped after ${budget.nodes}`);
  if (budget.edges > MAX_FLATTENED_EDGES)
    problems.push(`a graph with subgraphs may expand to at most ${MAX_FLATTENED_EDGES} edges; expansion stopped after ${budget.edges}`);
  return { graph: flat.graph, subgraphs, problems };
}

const byteLength = (s: string): number => new TextEncoder().encode(s).length;

/** Contract bridge between a subgraph node and its child: entries get declared/internal inputs, exits produce the declared outputs. */
function bridgeErrors(n: GraphNode, child: Graph, entries: string[], exits: SubgraphExit[]): string[] {
  const errors: string[] = [];
  const byId = new Map<string, GraphNode>(child.nodes.map((cn) => [cn.id, cn]));
  // Internal ancestors on the forward DAG (a back edge must not make a loop cover itself).
  const dag = withoutBackEdges(child);
  const parents = new Map<string, string[]>(child.nodes.map((cn) => [cn.id, []]));
  for (const e of dag.edges) parents.get(e.to)?.push(e.from);
  const cache = new Map<string, Set<string>>();
  const anc = (id: string): Set<string> => {
    let s = cache.get(id);
    if (s) return s;
    s = new Set();
    cache.set(id, s);
    for (const p of parents.get(id) ?? []) { s.add(p); for (const a of anc(p)) s.add(a); }
    return s;
  };
  for (const id of entries) {
    const entry = byId.get(id);
    if (!entry) continue;
    const upstream = [...anc(id)].flatMap((a) => byId.get(a)?.output.files ?? []);
    for (const f of entry.input.files) {
      if (n.input.files.some((x) => covers(x, f))) continue;
      if (upstream.some((o) => covers(o, f))) continue;
      errors.push(`entry "${id}" needs input "${f}" but subgraph.input.files does not declare it and no internal upstream node produces it`);
    }
  }
  const exitNodes: GraphNode[] = [];
  const seenExits = new Set<string>();
  for (const x of exits) {
    const xn = byId.get(x.node);
    if (xn && !seenExits.has(x.node)) { seenExits.add(x.node); exitNodes.push(xn); }
  }
  const exitOutputs = [...new Set(exitNodes.flatMap((x) => x.output.files))];
  for (const x of exitNodes)
    for (const o of x.output.files)
      if (!n.output.files.some((f) => covers(f, o)))
        errors.push(`exit "${x.id}" writes "${o}" but subgraph.output.files does not cover it`);
  for (const f of n.output.files)
    if (!exitOutputs.some((o) => covers(o, f)))
      errors.push(`subgraph.output.files declares "${f}" but no exit writes it`);
  return errors;
}

/** Recursively validate every child graph (shape, part structure, contract bridge, depth/size caps). */
function validateSubgraphs(g: Graph, depth: number, path: string[], designIds = new Map<string, string>()): string[] {
  const errors: string[] = [];
  for (const n of g.nodes) {
    if (nodeKind(n) !== "subgraph") continue;
    const here = [...path, n.id];
    const label = `subgraph "${here.join(" › ")}"`;
    const qualified = here.join("--");
    const other = designIds.get(qualified);
    if (other === undefined) designIds.set(qualified, label);
    else if (other !== label) errors.push(`${label}: its qualified id "${qualified}" collides with ${other}; rename one so nested ids do not collide`);
    const spec = n.subgraph;
    if (!spec || !isObj(spec.graph) || !Array.isArray(spec.exits)) continue; // shape already reported
    if (depth + 1 > MAX_SUBGRAPH_DEPTH) {
      errors.push(`${label}: subgraphs may be nested at most ${MAX_SUBGRAPH_DEPTH} levels deep`);
      continue;
    }
    const child = spec.graph;
    const shape: string[] = [];
    checkShape(child, shape);
    if (shape.length) { errors.push(...shape.map((e) => `${label}: ${e}`)); continue; }
    if (byteLength(JSON.stringify(child)) > SUBGRAPH_MAX_BYTES)
      errors.push(`${label}: the child graph must be at most ${SUBGRAPH_MAX_BYTES / 1024} KB serialized`);
    // A loop's back edge is not a reason to call its target "not an entry".
    const back = new Set(backEdges(child));
    const entries = child.nodes.filter((cn) => !child.edges.some((e) => !back.has(e) && e.to === cn.id)).map((cn) => cn.id);
    const part = validatePart(child.nodes, child.edges, entries, spec.exits);
    if (!part.ok) errors.push(...part.errors.map((e) => `${label}: ${e}`));
    errors.push(...bridgeErrors(n, child, entries, spec.exits).map((e) => `${label}: ${e}`));
    errors.push(...validateSubgraphs(child, depth + 1, here, designIds));
  }
  return errors;
}

/** Uniqueness and id-shape problems of the flattened graph (the expansion caps come from flattenGraph). */
function flattenedProblems(flat: FlattenedGraph): string[] {
  const errors: string[] = [];
  const ids = flat.graph.nodes.map((n) => n.id);
  const seen = new Set<string>();
  for (const id of ids) {
    if (!NODE_ID_RE.test(id))
      errors.push(`qualified node id "${id}" must match ^[a-z0-9][a-z0-9-]{0,62}$ (at most 63 characters)`);
    if (seen.has(id)) errors.push(`qualified node id "${id}" appears twice after flattening; rename a node so ids do not collide`);
    seen.add(id);
  }
  return errors;
}

/** Turn "sub--leaf" back into "sub › leaf" in a flattened validation error. */
function remapSubgraphError(message: string, subgraphs: Record<string, SubgraphInfo>): string {
  let out = message;
  for (const [id, info] of Object.entries(subgraphs).sort((a, b) => b[1].prefix.length - a[1].prefix.length))
    out = out.split(info.prefix).join(`${id.split("--").join(" › ")} › `);
  return out;
}

export function validateGraph(input: unknown, opts: ValidateOptions = {}): ValidationResult {
  const base = validateGraphBase(input, opts);
  if (!base.ok) return base;
  const g = base.graph;
  if (!g.nodes.some((n) => nodeKind(n) === "subgraph")) return base;
  const errors = validateSubgraphs(g, 0, []);
  if (errors.length) return { ok: false, errors };
  const flat = flattenGraph(g);
  const caps = [...flat.problems, ...flattenedProblems(flat)];
  if (caps.length) return { ok: false, errors: caps };
  const final = validateGraphBase(flat.graph, opts);
  if (final.ok) return final;
  return { ok: false, errors: final.errors.map((e) => remapSubgraphError(e, flat.subgraphs)) };
}

export type PartValidationResult = { ok: boolean; errors: string[] };

/**
 * Structural rules for a library part (a subgraph fragment spliced into a graph later):
 * at least one node, unique ids, no dangling/duplicate edges, entries/exits naming real nodes,
 * every node reachable from an entry and able to reach an exit, no milestone nodes, fork groups
 * fully internal and closed (exactly one internal join consumes each group, no exit inside a
 * branch), entries never fork targets, every condition route has an internal edge or is a
 * declared exit, and cycles only via a condition back edge to an ancestor. Node/edge *shape*
 * (titles, inputs/outputs, ...) is checkShape's job; input/output provenance is not checked
 * here because a part's inputs may be produced outside it.
 */
export function validatePart(
  nodes: GraphNode[],
  edges: GraphEdge[],
  entries: string[],
  exits: Array<{ node: string; route?: string }>,
): PartValidationResult {
  const errors: string[] = [];
  if (!Array.isArray(nodes)) return { ok: false, errors: ["part nodes must be an array"] };
  if (!Array.isArray(edges)) errors.push("part edges must be an array");
  else edges.forEach((e, i) => { if (!isObj(e) || typeof e.from !== "string" || typeof e.to !== "string" || typeof e.label !== "string") errors.push(`edges[${i}] must have string from, to and label`); });
  const es: GraphEdge[] = (Array.isArray(edges) ? edges : []).filter((e) => isObj(e) && typeof e.from === "string" && typeof e.to === "string");
  if (!nodes.length) errors.push("part must have at least one node");

  const ids = new Set<string>();
  for (const n of nodes) {
    if (typeof n?.id !== "string") continue;
    if (ids.has(n.id)) errors.push(`duplicate node id "${n.id}"`);
    ids.add(n.id);
  }
  const seenEdges = new Set<string>();
  for (const e of es) {
    const key = JSON.stringify([e.from, e.to]);
    if (seenEdges.has(key)) errors.push(`duplicate edge ${e.from} → ${e.to}`);
    seenEdges.add(key);
  }
  for (const e of es) {
    if (!ids.has(e.from)) errors.push(`edge ${e.from} → ${e.to}: unknown node "${e.from}"`);
    if (!ids.has(e.to)) errors.push(`edge ${e.from} → ${e.to}: unknown node "${e.to}"`);
    if (e.from === e.to) errors.push(`edge ${e.from} → ${e.to}: a node cannot depend on itself`);
  }
  if (errors.length) return { ok: false, errors };

  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    if (nodeKind(n) === "milestone") errors.push(`node "${n.id}": milestone nodes are not allowed in a part`);
    if (nodeKind(n) === "fanout") errors.push(`node "${n.id}": fanout nodes are not allowed in a part`);
    if (nodeKind(n) === "join" && n.join?.mode === "reduce") errors.push(`node "${n.id}": reduce joins are not allowed in a part`);
  }

  // entries / exits must name real nodes (and exit routes must be routes the node declares)
  const entryList = Array.isArray(entries) ? entries : [];
  if (!Array.isArray(entries)) errors.push("part entries must be an array");
  else if (!entryList.length) errors.push("part must declare at least one entry");
  const seenEntries = new Set<string>();
  for (const id of entryList) {
    if (typeof id !== "string" || !ids.has(id)) errors.push(`entry "${String(id)}" does not name a node in the part`);
    else if (seenEntries.has(id)) errors.push(`duplicate entry "${id}"`);
    else seenEntries.add(id);
  }
  const exitList = Array.isArray(exits) ? exits : [];
  if (!Array.isArray(exits)) errors.push("part exits must be an array");
  else if (!exitList.length) errors.push("part must declare at least one exit");
  const seenExits = new Set<string>();
  for (const x of exitList) {
    if (!isObj(x) || typeof x.node !== "string" || !ids.has(x.node)) { errors.push(`exit "${String((x as { node?: unknown })?.node)}" does not name a node in the part`); continue; }
    const key = JSON.stringify([x.node, x.route ?? null]);
    if (seenExits.has(key)) errors.push(`duplicate exit "${x.node}"${x.route ? ` via route "${x.route}"` : ""}`);
    else seenExits.add(key);
    const xn = byId.get(x.node)!;
    if (nodeKind(xn) === "condition" && x.route === undefined)
      errors.push(`exit "${x.node}" is a condition node; an exit from a condition must name its route`);
    else if (x.route !== undefined) {
      if (!(xn.condition?.routes ?? []).some((r) => r.name === x.route))
        errors.push(`exit "${x.node}" via route "${x.route}": route "${x.route}" is not one of node "${x.node}"'s condition routes`);
    }
  }

  // cycles: only a condition route edge may close one (a back edge to an internal ancestor)
  const g: Graph = { name: "part", goal: "", version: 1, nodes, edges: es };
  const back = backEdges(g);
  const isBack = new Set<GraphEdge>(back);
  const fwd = es.filter((e) => !isBack.has(e));
  const out = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  const indeg = new Map<string, number>(nodes.map((n) => [n.id, 0]));
  const parents = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of fwd) { out.get(e.from)?.push(e.to); indeg.set(e.to, indeg.get(e.to)! + 1); parents.get(e.to)?.push(e.from); }
  const pending = new Map(indeg);
  const ready = [...pending].filter(([, d]) => d === 0).map(([id]) => id);
  const topo: string[] = [];
  while (ready.length) {
    const id = ready.pop()!;
    topo.push(id);
    for (const t of out.get(id)!) { pending.set(t, pending.get(t)! - 1); if (pending.get(t) === 0) ready.push(t); }
  }
  if (topo.length < nodes.length) {
    const stuck = [...pending].filter(([, d]) => d > 0).map(([id]) => id);
    errors.push(`cycle detected among: ${stuck.join(", ")}; a loop is only allowed as a condition route edge that points back to an ancestor`);
    return { ok: false, errors };
  }
  for (const e of back) if (e.fork === true) errors.push(`edge ${e.from} → ${e.to}: a back edge may not be a fork edge`);
  if (errors.length) return { ok: false, errors };

  // fork targets and groups (mirrors validateGraph, plus closedness for a fragment)
  const forkEdges = fwd.filter((e) => e.fork === true);
  const forkEdgeInto = new Map<string, GraphEdge[]>();
  const forkEdgesFrom = new Map<string, GraphEdge[]>();
  for (const e of forkEdges) {
    (forkEdgeInto.get(e.to) ?? forkEdgeInto.set(e.to, []).get(e.to)!).push(e);
    (forkEdgesFrom.get(e.from) ?? forkEdgesFrom.set(e.from, []).get(e.from)!).push(e);
  }
  for (const id of entryList) if (typeof id === "string" && forkEdgeInto.has(id)) errors.push(`entry "${id}" is the target of a fork edge; a part entry cannot be a branch root`);
  for (const [root, fes] of forkEdgeInto) {
    if (parents.get(root)!.length !== 1 || fes.length !== 1)
      errors.push(`node "${root}" is a branch root (target of a fork edge) and must have exactly one incoming edge (that fork edge); it has ${parents.get(root)!.length}`);
    const k = nodeKind(byId.get(root)!);
    if (k !== "agent") errors.push(`node "${root}" is a branch root and must be an agent node, not "${k}"`);
  }
  for (const e of forkEdges) {
    const k = nodeKind(byId.get(e.to)!);
    if (k === "join" || k === "milestone") errors.push(`fork edge ${e.from} → ${e.to}: a fork edge may not target a ${k} node`);
    if (k === "condition") errors.push(`fork edge ${e.from} → ${e.to}: a fork edge may not target a condition node`);
  }
  for (const [source, fes] of forkEdgesFrom) {
    if (fes.length < 2) errors.push(`fork group from node "${source}" needs at least 2 fork edges; it has ${fes.length}`);
    if (new Set(fes.map((e) => e.to)).size !== fes.length) errors.push(`fork group from node "${source}" has duplicate branch roots`);
  }

  // workspaces (same scheme as validateGraph), then join -> group, mirroring its closedness rules
  const spaces: Record<string, string> = Object.fromEntries(nodes.map((n) => [n.id, "main"]));
  const parentWsOf = new Map<string, string>();
  const parentWorkspaceOf = (w: string): string => parentWsOf.get(w) ?? "main";
  for (const id of topo) {
    const n = byId.get(id)!;
    const fe = forkEdgeInto.get(id)?.[0];
    if (fe) {
      const prefix = spaces[fe.from] === "main" ? fe.from : spaces[fe.from];
      spaces[id] = `${prefix}/${id}`;
      parentWsOf.set(spaces[id]!, spaces[fe.from]!);
      continue;
    }
    const ps = parents.get(id)!;
    if (!ps.length) continue;
    // A reduce join stays in its body's workspace; a fork join returns to the branch parent's.
    if (nodeKind(n) === "join" && n.join?.mode !== "reduce") {
      const w = parentWorkspaceOf(spaces[ps[0]!]!);
      if (ps.some((p) => parentWorkspaceOf(spaces[p]!) !== w)) errors.push(`node "${id}": a join's parents must all be branches of the same fork group`);
      spaces[id] = w;
      continue;
    }
    const ws = new Set(ps.map((p) => spaces[p]));
    if (ws.size > 1) errors.push(`node "${id}" takes inputs from different workspaces (${[...ws].join(", ")}); only a join can bring branches back`);
    spaces[id] = ws.size === 1 ? ps.map((p) => spaces[p])[0]! : spaces[ps[0]!]!;
  }
  // Entries splice in from outside the part, so they must sit in the main workspace (fork targets were rejected above).
  for (const id of entryList) {
    if (typeof id === "string" && ids.has(id) && spaces[id] !== "main")
      errors.push(`entry "${id}" is inside a fork branch of the part (workspace "${spaces[id]}"); entries must be in the main workspace`);
  }
  const ancestors = new Map<string, Set<string>>();
  const anc = (id: string): Set<string> => {
    let s = ancestors.get(id);
    if (s) return s;
    s = new Set([id]);
    ancestors.set(id, s);
    for (const p of parents.get(id)!) for (const a of anc(p)) s.add(a);
    return s;
  };
  for (const n of nodes) anc(n.id);

  const groupKeyBySource = new Map<string, string>();
  for (const j of nodes.filter((n) => nodeKind(n) === "join")) {
    if (j.join?.mode === "reduce") continue; // reduce joins are rejected in a part above
    const ps = parents.get(j.id)!;
    if (!ps.length) { errors.push(`node "${j.id}": a join must have parents (branches of a fork group)`); continue; }
    const sources = new Set<string>();
    for (const p of ps) {
      const ws = spaces[p]!;
      const owners = [...forkEdgesFrom.entries()].filter(([, fes]) => fes.some((e) => spaces[e.to] === ws)).map(([s]) => s);
      if (!owners.length) errors.push(`node "${j.id}": parent "${p}" is not in a branch of a fork group; a join's parents must all be branches of one fork group`);
      else sources.add(owners.find((s) => spaces[s] === parentWorkspaceOf(ws)) ?? owners[0]!);
    }
    if (sources.size > 1) errors.push(`node "${j.id}" takes inputs from different fork groups (${[...sources].join(", ")}); a join can bring back exactly one group`);
    if (sources.size === 1) {
      const source = [...sources][0]!;
      if (groupKeyBySource.has(source)) errors.push(`fork group from node "${source}" has more than one join ("${groupKeyBySource.get(source)}" and "${j.id}"); each fork group needs exactly one join`);
      else groupKeyBySource.set(source, j.id);
    }
  }
  for (const source of forkEdgesFrom.keys()) {
    if (!groupKeyBySource.has(source) && forkEdgesFrom.get(source)!.length >= 2)
      errors.push(`fork group from node "${source}" has no join inside the part; every fork group must be closed by exactly one join in the part`);
  }
  if (!errors.length) {
    for (const [source, joinId] of groupKeyBySource) {
      const branches = forkEdgesFrom.get(source)!.map((e) => ({ root: e.to, workspace: spaces[e.to]! }));
      for (const b of branches) if (!anc(joinId).has(b.root)) errors.push(`fork group from node "${source}": branch "${b.root}" does not feed join "${joinId}"`);
      for (const [w, members] of branchMembers(spaces, g)) {
        if (!branches.some((b) => b.workspace === w)) continue;
        for (const id of members) if (!anc(joinId).has(id)) errors.push(`node "${id}" is inside branch "${w}" of the fork group from "${source}" but is not an ancestor of join "${joinId}"; every branch node must feed the join`);
      }
    }
  }
  // closedness: no exit may cut a branch short — an exit inside a branch would splice a fork
  // group whose join sits outside the part.
  const branchWorkspaces = [...forkEdgesFrom.values()].flatMap((fes) => fes.map((e) => spaces[e.to]!));
  for (const x of exitList) {
    if (!isObj(x) || typeof x.node !== "string" || !ids.has(x.node)) continue;
    const w = spaces[x.node]!;
    if (branchWorkspaces.some((bw) => w === bw || w.startsWith(bw + "/")))
      errors.push(`exit "${x.node}" is inside a fork branch of the part; fork groups must be closed inside the part (exit at the join or after it)`);
  }

  // condition routes: edges leaving a condition carry a declared route; every declared route
  // has an internal edge or is a declared exit with that route.
  const edgesFrom = new Map<string, GraphEdge[]>(nodes.map((n) => [n.id, []]));
  for (const e of es) edgesFrom.get(e.from)?.push(e);
  for (const c of nodes.filter((n) => nodeKind(n) === "condition")) {
    const names = new Set((c.condition?.routes ?? []).map((r) => r.name));
    for (const e of edgesFrom.get(c.id)!) {
      if (e.fork === true) errors.push(`edge ${e.from} → ${e.to}: an edge leaving a condition may not be a fork edge`);
      if (e.route === undefined) errors.push(`edge ${e.from} → ${e.to}: an edge leaving condition "${c.id}" must have a route`);
      else if (!names.has(e.route)) errors.push(`edge ${e.from} → ${e.to}: route "${e.route}" is not one of condition "${c.id}"'s routes; declared routes: ${[...names].join(", ")}`);
    }
    for (const r of c.condition?.routes ?? []) {
      const hasEdge = edgesFrom.get(c.id)!.some((e) => e.route === r.name);
      const hasExit = exitList.some((x) => isObj(x) && x.node === c.id && x.route === r.name);
      if (hasEdge && hasExit) errors.push(`node "${c.id}": route "${r.name}" has both an internal edge and a declared exit; a route leaves the part exactly once (internal edge XOR exit)`);
      else if (!hasEdge && !hasExit) errors.push(`node "${c.id}": route "${r.name}" has no edge inside the part and is not a declared exit`);
    }
  }
  for (const e of es) if (e.route !== undefined && nodeKind(byId.get(e.from)!) !== "condition") errors.push(`edge ${e.from} → ${e.to}: route is only allowed on edges leaving a condition node`);

  // reachability: every node is reachable from some entry and can reach some exit
  const reach = (seeds: string[], adj: Map<string, string[]>): Set<string> => {
    const seen = new Set<string>();
    const stack = [...seeds];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const t of adj.get(id) ?? []) stack.push(t);
    }
    return seen;
  };
  const fwdAdj = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  const revAdj = new Map<string, string[]>(nodes.map((n) => [n.id, []]));
  for (const e of es) { fwdAdj.get(e.from)?.push(e.to); revAdj.get(e.to)?.push(e.from); }
  const fromEntries = reach(entryList.filter((id) => typeof id === "string" && ids.has(id)), fwdAdj);
  const toExits = reach(exitList.filter((x) => isObj(x) && typeof x.node === "string" && ids.has(x.node)).map((x) => x.node as string), revAdj);
  for (const n of nodes) {
    if (!fromEntries.has(n.id)) errors.push(`node "${n.id}" is not reachable from any entry of the part`);
    if (!toExits.has(n.id)) errors.push(`node "${n.id}" cannot reach any exit of the part`);
  }

  return errors.length ? { ok: false, errors } : { ok: true, errors: [] };
}

/**
 * Compute each node's workspace and all fork groups. ONLY VALID TO CALL ON A GRAPH
 * THAT PASSED validateGraph: on an invalid graph the results are partial and wrong.
 * Workspace ids are "main" or "<sourceId>/<rootId>" (nested: a/b/c).
 */
export function analyzeWorkspaces(full: Graph): WorkspaceAnalysis {
  const g = withoutBackEdges(full);
  const parents = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  const out = new Map<string, string[]>(g.nodes.map((n) => [n.id, []]));
  const indeg = new Map<string, number>(g.nodes.map((n) => [n.id, 0]));
  for (const e of g.edges) {
    parents.get(e.to)!.push(e.from);
    out.get(e.from)!.push(e.to);
    indeg.set(e.to, indeg.get(e.to)! + 1);
  }
  const byId = new Map(g.nodes.map((n) => [n.id, n]));
  const forkInto = new Map<string, string>();
  const forkFrom = new Map<string, string[]>();
  for (const e of g.edges) {
    if (e.fork !== true) continue;
    forkInto.set(e.to, e.from);
    if (!forkFrom.has(e.from)) forkFrom.set(e.from, []);
    forkFrom.get(e.from)!.push(e.to);
  }

  const pending = new Map(indeg);
  const ready = [...pending].filter(([, d]) => d === 0).map(([id]) => id);
  const workspaceOf: Record<string, string> = Object.fromEntries(g.nodes.map((n) => [n.id, "main"]));
  const parentWs = new Map<string, string>();
  while (ready.length) {
    const id = ready.pop()!;
    const src = forkInto.get(id);
    if (src) {
      const prefix = workspaceOf[src] === "main" ? src : workspaceOf[src];
      workspaceOf[id] = `${prefix}/${id}`;
      parentWs.set(workspaceOf[id], workspaceOf[src]);
    } else if (nodeKind(byId.get(id)!) === "join" && byId.get(id)!.join?.mode !== "reduce") {
      // A reduce join stays in its body's lane, like validateGraph; a fork join returns to the branch parent's.
      workspaceOf[id] = parentWs.get(workspaceOf[parents.get(id)![0]!]) ?? "main";
    } else if (parents.get(id)!.length) workspaceOf[id] = workspaceOf[parents.get(id)![0]!];
    for (const t of out.get(id)!) {
      pending.set(t, pending.get(t)! - 1);
      if (pending.get(t) === 0) ready.push(t);
    }
  }

  // Ancestors (for grouping branch members).
  const ancestors = new Map<string, Set<string>>();
  const anc = (id: string): Set<string> => {
    let s = ancestors.get(id);
    if (s) return s;
    s = new Set();
    ancestors.set(id, s);
    for (const p of parents.get(id)!) { s.add(p); for (const a of anc(p)) s.add(a); }
    return s;
  };
  const groups: ForkGroupInfo[] = [];
  for (const [source, roots] of forkFrom) {
    const branchWs = new Set(roots.map((r) => workspaceOf[r]));
    const join = g.nodes.find((n) =>
      nodeKind(n) === "join" &&
      n.join?.mode !== "reduce" &&
      parents.get(n.id)!.length > 0 &&
      parents.get(n.id)!.every((p) => branchWs.has(workspaceOf[p]))
    )!;
    const branches = roots.map((root) => ({
      root,
      workspace: workspaceOf[root],
      nodes: g.nodes.filter((n) => {
        const w = workspaceOf[n.id];
        return w === workspaceOf[root] || w.startsWith(workspaceOf[root] + "/");
      }).map((n) => n.id).filter((id) => id !== join.id && anc(join.id).has(id)),
    }));
    groups.push({ source, parentWorkspace: workspaceOf[source], join: join.id, branches });
  }
  return { workspaceOf, groups };
}

// ---- loading existing graph.json files -------------------------------------
export interface LoadedGraph {
  /** The graph with removed fields dropped. For a legacy graph it is for display only and may not pass validateGraph. */
  graph: Graph;
  /**
   * Set when the graph cannot run: it uses features that no longer exist (command nodes, timeouts,
   * exit-code routes, regex routes) or extension kinds whose extension is not installed/enabled.
   */
  legacy?: string;
}

/** One extension the server can resolve for loadGraph: its id and manifest digest. */
export interface ExtensionAvailability {
  id: string;
  digest?: string;
}

export interface LoadGraphOptions {
  /** Installed and enabled extensions. Without it none is available, so an ext: kind graph is unrunnable. */
  extensions?: readonly ExtensionAvailability[];
}

/**
 * Turn a parsed graph.json into a Graph without validating it. Fields that were silently dropped from the
 * model (global Run settings, review, milestone.approve/scope) are removed. Graphs that use command
 * nodes, timeoutSec, exitCodes or match are flagged `legacy` with a reason: they are shown read-only and
 * must never be started or resumed. An ext: kind whose extension is not pinned, not available, has no
 * digest to verify, or whose digest changed is flagged the same way. The input is not modified.
 */
export function loadGraph(raw: unknown, opts: LoadGraphOptions = {}): LoadedGraph {
  const graph = structuredClone(raw) as Graph;
  if (!isObj(graph)) return { graph };
  const g = graph as unknown as Record<string, unknown>;
  const found: string[] = [];
  cleanGraph(g, found);
  const shown = found.slice(0, 4).join(", ") + (found.length > 4 ? `, and ${found.length - 4} more` : "");
  const legacy = found.length
    ? `This graph uses features that no longer exist (${shown}). It is shown read-only and cannot be run; ask the Architect to rebuild it.`
    : undefined;

  // Extension kinds must be pinned by the graph and resolvable on this server.
  const pins = new Map<string, string>();
  for (const p of Array.isArray(g.extensions) ? g.extensions : [])
    if (isObj(p) && typeof p.id === "string" && typeof p.digest === "string") pins.set(p.id, p.digest);
  const available = new Map((opts.extensions ?? []).map((e) => [e.id, e.digest]));
  const extProblems: string[] = [];
  for (const n of Array.isArray(g.nodes) ? g.nodes : []) {
    if (!isObj(n) || typeof n.kind !== "string") continue;
    const parsed = parseExtKind(n.kind);
    if (!parsed) continue;
    const id = typeof n.id === "string" ? n.id : "?";
    const pin = pins.get(parsed.extId);
    if (pin === undefined) extProblems.push(`extension "${parsed.extId}" is not pinned by this graph (node "${id}")`);
    else if (!available.has(parsed.extId)) extProblems.push(`extension "${parsed.extId}" is not installed or enabled (node "${id}")`);
    else if (available.get(parsed.extId) === undefined)
      extProblems.push(`extension "${parsed.extId}" has no digest, so this graph's pin cannot be verified (node "${id}")`);
    else if (available.get(parsed.extId) !== pin)
      extProblems.push(`extension "${parsed.extId}" changed since this graph was applied (node "${id}")`);
  }
  if (!extProblems.length) return legacy ? { graph, legacy } : { graph };
  const shownExt = extProblems.slice(0, 4).join(", ") + (extProblems.length > 4 ? `, and ${extProblems.length - 4} more` : "");
  const extMessage = `This graph uses extensions that are not installed or enabled (${shownExt}). It is shown read-only and cannot be run; install or enable them, or ask the Architect to rebuild it.`;
  return { graph, legacy: legacy ? `${legacy} ${extMessage}` : extMessage };
}

/**
 * Drop removed fields from a graph and its subgraph children, in place, recording legacy features in `found`.
 * `full` also drops review and milestone.approve/scope; import and duplicate pass false so those still fail validation.
 */
function cleanGraph(g: Record<string, unknown>, found: string[], prefix = "", full = true): void {
  for (const k of GLOBAL_ONLY_FIELDS) delete g[k];
  for (const n of Array.isArray(g.nodes) ? g.nodes : []) {
    if (!isObj(n)) continue;
    const id = prefix + (typeof n.id === "string" ? n.id : "?");
    for (const k of GLOBAL_ONLY_FIELDS) delete n[k];
    if (full) {
      delete n.review;
      if (isObj(n.milestone)) {
        delete n.milestone.approve;
        delete n.milestone.scope;
        if (Object.keys(n.milestone).length === 0) delete n.milestone;
      }
      if (n.kind === "command" || n.command !== undefined) found.push(`command node "${id}"`);
      if (n.timeoutSec !== undefined) found.push(`timeoutSec on "${id}"`);
      for (const f of REMOVED_ROUTE_FIELDS)
        if (n[f] !== undefined) found.push(`${f} on "${id}"`);
      const routes = isObj(n.condition) && Array.isArray(n.condition.routes) ? n.condition.routes : [];
      for (const r of routes) {
        if (!isObj(r)) continue;
        if (r.exitCodes !== undefined) found.push(`exitCodes on route "${String(r.name)}" of "${id}"`);
        if (r.match !== undefined) found.push(`match on route "${String(r.name)}" of "${id}"`);
      }
    }
    if (isObj(n.subgraph) && isObj(n.subgraph.graph)) cleanGraph(n.subgraph.graph as Record<string, unknown>, found, `${id} › `, full);
  }
  if (!full) return;
  for (const e of Array.isArray(g.edges) ? g.edges : []) {
    if (!isObj(e)) continue;
    for (const f of REMOVED_ROUTE_FIELDS)
      if (e[f] !== undefined) found.push(`${f} on edge ${prefix}${String(e.from)} → ${String(e.to)}`);
  }
}

/**
 * Old-graph tolerance for import and duplicate: drop global Run-setting fields only, recursively, so a graph
 * saved before the validator rejected them still imports. Other removed fields (review, milestone, command...)
 * are left in place and still rejected by validateGraph.
 */
export function stripGlobalRunSettings<T>(graph: T): T {
  const g = structuredClone(graph) as Record<string, unknown>;
  if (isObj(g)) cleanGraph(g, [], "", false);
  return g as T;
}
