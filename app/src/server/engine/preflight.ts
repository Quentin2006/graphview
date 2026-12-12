// Run preflight (A4): one sheet of pass/warn/fail checks shown before a run starts.
// Fails block the start; warnings need an explicit "start anyway" (the POST /run force flag).
// Every external probe is injectable so the checks are unit-testable without git/Podman/models.
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { defaultRunSettings, type RunSettings } from "../../shared/settings.ts";
import type { PreflightItem, PreflightResult } from "../../shared/preflight.ts";
import { effectiveIsolation, flattenGraph, mountProblem, nodeKind } from "../../shared/validate.ts";
import { analyzeLanes } from "../../shared/lanes.ts";
import { systemGitRunner, type GitRunner } from "./gitflow.ts";
import { PODMAN_SETUP, resolveCanonicalMounts, resolveRuntime } from "./podman.ts";
import { parseModel } from "./settings.ts";

/** The slice of a pi-ai model the checks read (extra catalog fields are ignored). */
export interface PreflightModel {
  provider: string;
  id: string;
  type?: string;
  contextWindow?: number;
  supportsTools?: boolean;
  compat?: { supportsTools?: boolean };
}

export interface PreflightDeps {
  graph: Graph;
  projectDir: string;
  git?: GitRunner;
  /** Container-runtime probe; defaults to resolveRuntime("auto"). */
  detectContainer?: () => Promise<{ available: boolean; error?: string; runtime?: string }>;
  /** Model registry (pi-ai Models). Omitted = availability is not checked (pass), but a graph
   *  whose model nodes resolve to no model ref at all still fails. */
  models?: { getAvailable(): Promise<readonly PreflightModel[]> };
  /** Probe budget override (tests). Defaults: git 5s per call, container probe 10s. */
  timeoutMs?: number;
  /** The model nodes without one resolve to (settings default), as "provider/modelId", or null. */
  resolvedDefaultModel?: string | null;
  runSettings?: RunSettings;
  /** Mount readability probe: (path, needsWrite) => usable. */
  access?: (path: string, writable: boolean) => boolean;
  pathExists?: (path: string) => boolean;
}

const item = (id: string, label: string, status: PreflightItem["status"], detail: string, fix?: string): PreflightItem =>
  ({ id, label, status, detail, ...(fix ? { fix } : {}) });

/** Nodes that spend tokens / may need a model: agent, condition and join (milestone and subgraph do not). */
const modelKinds = new Set(["agent", "condition", "join"]);

/** Rough per-node token estimate: prompt text at ~4 chars/token plus a fixed tool-loop allowance. */
export function estimateNodeTokens(node: GraphNode): number {
  return Math.ceil(node.prompt.length / 4) + 8_000;
}

/** Rough whole-graph token estimate (flattened; subgraph wrappers excluded by flattening). */
export function estimateTokens(graph: Graph): number {
  return flattenGraph(graph).graph.nodes
    .filter((n) => modelKinds.has(nodeKind(n)) || nodeKind(n).startsWith("ext:"))
    .reduce((sum, n) => sum + estimateNodeTokens(n), 0);
}

/** Short budgets for preflight probes: a hung git/podman must not stall a run start for minutes. */
export const PREFLIGHT_GIT_TIMEOUT_MS = 5_000;
export const PREFLIGHT_CONTAINER_TIMEOUT_MS = 10_000;

async function gitChecks(deps: PreflightDeps, items: PreflightItem[]): Promise<void> {
  const git = deps.git ?? systemGitRunner;
  const dir = deps.projectDir;
  const gitTimeoutMs = deps.timeoutMs ?? PREFLIGHT_GIT_TIMEOUT_MS;
  const runGit = (args: string[]) => git(args, dir, undefined, { timeoutMs: gitTimeoutMs });
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"]);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    // A production start goes through setupGraph -> ensureGraphBranch, which refuses a non-repo.
    items.push(item("git", "Git repository", "fail", "not a git repository — a run branches from HEAD, so it cannot start", `Run 'git init' in ${dir} and make a first commit, then run again`));
    return;
  }
  const head = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  if (!head.ok) {
    items.push(item("git", "Git repository", "fail", "the project has no commits yet — a run branches from HEAD, so it cannot start", "Make a first commit, then run again"));
    return;
  }
  // .graph is Graphview's own state (the engine reads the host copy), excluded like advanceBranch does.
  const status = await runGit(["status", "--porcelain", "--", ".", ":(exclude,top).graph"]);
  if (!status.ok) {
    const why = (status.stderr.trim() || status.stdout.trim()).slice(0, 200);
    items.push(item("git-dirty", "Working tree", "warn", `could not read working tree status${why ? `: ${why}` : ""}`, "Start anyway if you know why, or fix the cause and retry"));
  } else {
    const dirtyFiles = status.stdout.split("\n").filter((l) => l.trim()).length;
    items.push(dirtyFiles > 0
      ? item("git-dirty", "Working tree", "warn", `${dirtyFiles} uncommitted file(s); a run branches from HEAD and your edits stay out`, "Commit or stash them first, or start anyway")
      : item("git-dirty", "Working tree", "pass", "clean"));
  }

  const gitDirRes = await runGit(["rev-parse", "--git-dir"]);
  const gitDir = gitDirRes.ok ? gitDirRes.stdout.trim() : ".git";
  const absGitDir = gitDir.startsWith("/") ? gitDir : join(dir, gitDir);
  const exists = deps.pathExists ?? existsSync;
  const mergeHead = await runGit(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  const rebasing = exists(join(absGitDir, "rebase-merge")) || exists(join(absGitDir, "rebase-apply"));
  items.push(mergeHead.ok || rebasing
    ? item("git-merge", "Merge / rebase state", "fail", rebasing ? "a rebase is in progress" : "a merge is in progress (MERGE_HEAD present)", "Finish or abort it (git merge --abort / git rebase --abort), then run again")
    : item("git-merge", "Merge / rebase state", "pass", "no merge or rebase in progress"));

  const upstream = await runGit(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  if (!upstream.ok || !upstream.stdout.trim()) {
    items.push(item("git-diverged", "Upstream divergence", "pass", "no upstream configured for this branch"));
    return;
  }
  const counts = await runGit(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]);
  const [ahead = 0, behind = 0] = counts.ok ? counts.stdout.trim().split(/\s+/).map(Number) : [Number.NaN, Number.NaN];
  if (!counts.ok || !Number.isFinite(ahead) || !Number.isFinite(behind)) {
    const why = (counts.stderr.trim() || counts.stdout.trim()).slice(0, 200);
    items.push(item("git-diverged", "Upstream divergence", "warn", `could not read upstream state${why ? `: ${why}` : ""}`, "Start anyway if you know why, or fix the cause and retry"));
  } else if (ahead > 0 && behind > 0) {
    items.push(item("git-diverged", "Upstream divergence", "warn", `local and upstream have diverged (${ahead} ahead, ${behind} behind)`, "Rebase or merge upstream first, or start anyway"));
  } else if (behind > 0) {
    items.push(item("git-diverged", "Upstream divergence", "pass", `${behind} commit(s) behind upstream`));
  } else if (ahead > 0) {
    items.push(item("git-diverged", "Upstream divergence", "pass", `${ahead} commit(s) ahead of upstream`));
  } else {
    items.push(item("git-diverged", "Upstream divergence", "pass", "in sync with upstream"));
  }
}

async function containerCheck(deps: PreflightDeps, items: PreflightItem[]): Promise<void> {
  const nodes = flattenGraph(deps.graph).graph.nodes;
  // Mirrors the engine: condition/milestone nodes always run on the host.
  const needs = nodes.some((n) => {
    const k = nodeKind(n);
    return k !== "condition" && k !== "milestone" && effectiveIsolation(n) === "container";
  });
  if (!needs) {
    items.push(item("container", "Container runtime", "pass", "no node needs container isolation"));
    return;
  }
  const detect = deps.detectContainer ?? (async () => {
    const r = await resolveRuntime("auto");
    return r.ok ? { available: true, runtime: r.runtime } : { available: false, error: r.error };
  });
  const containerTimeoutMs = deps.timeoutMs ?? PREFLIGHT_CONTAINER_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  const d = await Promise.race([
    detect(),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${containerTimeoutMs}ms`)), containerTimeoutMs); }),
  ]).catch((e) => {
    items.push(item("container", "Container runtime", "warn", `could not check container runtime: ${(e as Error).message}`, "Start anyway if you know why, or fix the cause and retry"));
    return null;
  }).finally(() => { if (timer) clearTimeout(timer); });
  if (!d) return;
  const fix = `Install Podman or Docker (e.g. \`${PODMAN_SETUP.commands.arch}\` or \`${PODMAN_SETUP.commands.debian}\`), or switch the nodes to host isolation`;
  items.push(d.available
    ? item("container", "Container runtime", "pass", `${d.runtime ?? "container runtime"} available`)
    : item("container", "Container runtime", "fail", d.error ?? "no container runtime available", fix));
}

function mountCheck(deps: PreflightDeps, items: PreflightItem[]): void {
  const flat = flattenGraph(deps.graph).graph;
  if (!flat.nodes.some((n) => n.mounts?.length)) {
    items.push(item("mounts", "Mounts", "pass", "no extra mounts"));
    return;
  }
  // The engine's first-line validation (laneMounts -> unsafeGraphMount), before canonicalising.
  for (const n of flat.nodes) {
    for (const m of n.mounts ?? []) {
      const problem = mountProblem(m.path);
      if (problem) {
        items.push(item("mounts", "Mounts", "fail", `refusing mount "${m.path}": ${problem}`, "Fix or remove the offending mount on the node"));
        return;
      }
    }
  }
  // The engine authorises mounts per lane, so a path may be ro in one lane and rw in another.
  const { laneOf } = analyzeLanes(flat);
  const byLane = new Map<string, NonNullable<GraphNode["mounts"]>>();
  for (const n of flat.nodes) {
    const lane = laneOf[n.id] ?? n.id;
    byLane.set(lane, [...(byLane.get(lane) ?? []), ...(n.mounts ?? [])]);
  }
  const access = deps.access ?? ((p: string, writable: boolean) => {
    try { accessSync(p, writable ? constants.W_OK : constants.R_OK); return true; } catch { return false; }
  });
  const checked = new Map<string, { path: string; mode: string }>();
  const problems: string[] = [];
  for (const laneMounts of byLane.values()) {
    if (!laneMounts.length) continue;
    const canon = resolveCanonicalMounts(laneMounts);
    if (!canon.ok) {
      items.push(item("mounts", "Mounts", "fail", canon.error, "Fix or remove the offending mount on the node"));
      return;
    }
    for (const m of canon.mounts) {
      const key = `${m.path}:${m.mode}`;
      if (checked.has(key)) continue;
      checked.set(key, m);
      if (!access(m.path, m.mode === "rw")) problems.push(`"${m.path}" is not ${m.mode === "rw" ? "writable" : "readable"}`);
    }
  }
  items.push(problems.length
    ? item("mounts", "Mounts", "fail", problems.slice(0, 3).join("; "), "Create the path or fix its permissions, or remove the mount")
    : item("mounts", "Mounts", "pass", `${checked.size} mount(s) exist and are usable`));
}

function budgetCheck(deps: PreflightDeps, items: PreflightItem[]): void {
  const s = deps.runSettings ?? defaultRunSettings();
  const estimate = estimateTokens(deps.graph);
  const fmt = (n: number) => `~${n.toLocaleString("en-US")} tokens`;
  if (s.tokenStopAt > 0) {
    items.push(estimate > s.tokenStopAt
      ? item("budget", "Token budget", "warn", `rough estimate ${fmt(estimate)} exceeds the stop budget of ${s.tokenStopAt.toLocaleString("en-US")}`, "Raise the stop budget in Settings → Run limits, or start anyway")
      : item("budget", "Token budget", "pass", `rough estimate ${fmt(estimate)} within the stop budget ${s.tokenStopAt.toLocaleString("en-US")}`));
  } else if (s.tokenWarnAt > 0) {
    items.push(estimate > s.tokenWarnAt
      ? item("budget", "Token budget", "warn", `rough estimate ${fmt(estimate)} exceeds the warn budget of ${s.tokenWarnAt.toLocaleString("en-US")}`, "Raise the warn budget in Settings → Run limits, or start anyway")
      : item("budget", "Token budget", "pass", `rough estimate ${fmt(estimate)} within the warn budget ${s.tokenWarnAt.toLocaleString("en-US")}`));
  } else {
    items.push(item("budget", "Token budget", "pass", "no token budget set (unlimited) — set one in Settings → Run limits to cap spend"));
  }
}

async function modelChecks(deps: PreflightDeps, items: PreflightItem[]): Promise<void> {
  const nodes = flattenGraph(deps.graph).graph.nodes;
  const refFor = (n: GraphNode): string | undefined =>
    n.model ?? deps.graph.defaultModel ?? deps.resolvedDefaultModel ?? undefined;
  const byRef = new Map<string, GraphNode[]>();
  let needsModel = false;
  for (const n of nodes) {
    const k = nodeKind(n);
    if (!modelKinds.has(k) && !k.startsWith("ext:")) continue;
    needsModel = true;
    const ref = refFor(n);
    if (ref) byRef.set(ref, [...(byRef.get(ref) ?? []), n]);
  }
  // Decided from the resolved refs alone, before the registry: with no ref at all there is
  // nothing to check availability against, and that is a fail however the registry is wired.
  if (!byRef.size) {
    items.push(needsModel
      ? item("models", "Models", "fail", "no model connected for this graph's nodes", "Connect a model in Settings → Models")
      : item("models", "Models", "pass", "no node needs a model"));
    return;
  }
  if (!deps.models) {
    // No registry injected (e.g. bare test harnesses): refs exist, so do not block the start.
    items.push(item("models", "Models", "pass", "model availability not checked (no model registry)"));
    return;
  }
  let available: readonly PreflightModel[];
  try {
    available = await deps.models.getAvailable();
  } catch (e) {
    items.push(item("models", "Models", "warn", `model availability check failed: ${(e as Error).message}`, "Start anyway if you know why, or fix the cause and retry"));
    return;
  }
  for (const [ref, refNodes] of byRef) {
    const id = `model:${ref}`;
    const label = `Model ${ref}`;
    let parsed: { provider: string; modelId: string };
    try { parsed = parseModel(ref); }
    catch { items.push(item(id, label, "fail", `"${ref}" is not a provider/modelId reference`, "Pick a model in Settings → Models")); continue; }
    const m = available.find((x) => x.provider === parsed.provider && x.id === parsed.modelId);
    if (!m) {
      items.push(item(id, label, "fail", `"${ref}" is not an available model`, "Reconnect its provider or pick another model in Settings → Models"));
      continue;
    }
    if (m.type && m.type !== "chat") {
      items.push(item(id, label, "fail", `"${ref}" is a ${m.type} model, not a chat model`, "Pick a chat model in Settings → Models"));
      continue;
    }
    if (m.supportsTools === false || m.compat?.supportsTools === false) {
      items.push(item(id, label, "fail", `"${ref}" does not accept tool calls, which nodes need`, "Pick a tool-calling model in Settings → Models"));
      continue;
    }
    const needed = Math.max(...refNodes.map((n) => estimateNodeTokens(n))) + 4_096;
    if (m.contextWindow && m.contextWindow < needed) {
      items.push(item(id, label, "fail", `context window ${m.contextWindow.toLocaleString("en-US")} is smaller than the ~${needed.toLocaleString("en-US")} tokens its largest prompt needs`, "Pick a larger-context model in Settings → Models"));
      continue;
    }
    items.push(m.contextWindow
      ? item(id, label, "pass", `available, ~${needed.toLocaleString("en-US")} tokens needed of ${m.contextWindow.toLocaleString("en-US")} context`)
      : item(id, label, "warn", "available, but its context window is unknown", "Set the context window on the endpoint if this is a custom model, or start anyway"));
  }
}

/** Run every preflight check for one graph. Never throws: a broken probe becomes a warn/fail item. */
export async function runPreflight(deps: PreflightDeps): Promise<PreflightResult> {
  const items: PreflightItem[] = [];
  const guard = async (fn: () => Promise<void> | void, id: string, label: string) => {
    try { await fn(); }
    catch (e) { items.push(item(id, label, "warn", `check failed: ${(e as Error).message}`, "Start anyway if you know why, or fix the cause and retry")); }
  };
  await guard(() => gitChecks(deps, items), "git", "Git state");
  await guard(() => containerCheck(deps, items), "container", "Container runtime");
  guard(() => mountCheck(deps, items), "mounts", "Mounts");
  guard(() => budgetCheck(deps, items), "budget", "Token budget");
  await guard(() => modelChecks(deps, items), "models", "Models");
  return { ok: !items.some((i) => i.status === "fail"), items };
}
