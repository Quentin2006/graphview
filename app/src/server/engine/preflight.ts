// Run preflight (A4): one sheet of pass/warn/fail checks shown before a run starts.
// Fails block the start; warnings need an explicit "start anyway" (the POST /run force flag).
// Every external probe is injectable so the checks are unit-testable without git/Podman/models.
import { accessSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import type { Graph, GraphNode } from "../../shared/types.ts";
import { defaultRunSettings, type RunSettings } from "../../shared/settings.ts";
import type { PreflightItem, PreflightResult } from "../../shared/preflight.ts";
import { effectiveIsolation, flattenGraph, nodeKind } from "../../shared/validate.ts";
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
  /** Model registry (pi-ai Models). Omitted = model checks are skipped with a warning. */
  models?: { getAvailable(): Promise<readonly PreflightModel[]> };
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

async function gitChecks(deps: PreflightDeps, items: PreflightItem[]): Promise<void> {
  const git = deps.git ?? systemGitRunner;
  const dir = deps.projectDir;
  const inside = await git(["rev-parse", "--is-inside-work-tree"], dir);
  if (!inside.ok || inside.stdout.trim() !== "true") {
    // Host-isolation projects run without git today; the git checks simply do not apply.
    items.push(item("git", "Git repository", "pass", "not a git repository — git checks skipped"));
    return;
  }
  const status = await git(["status", "--porcelain"], dir);
  const dirtyFiles = status.ok ? status.stdout.split("\n").filter((l) => l.trim()).length : 0;
  items.push(dirtyFiles > 0
    ? item("git-dirty", "Working tree", "warn", `${dirtyFiles} uncommitted file(s); a run branches from HEAD and your edits stay out`, "Commit or stash them first, or start anyway")
    : item("git-dirty", "Working tree", "pass", "clean"));

  const gitDirRes = await git(["rev-parse", "--git-dir"], dir);
  const gitDir = gitDirRes.ok ? gitDirRes.stdout.trim() : ".git";
  const absGitDir = gitDir.startsWith("/") ? gitDir : join(dir, gitDir);
  const exists = deps.pathExists ?? existsSync;
  const mergeHead = await git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], dir);
  const rebasing = exists(join(absGitDir, "rebase-merge")) || exists(join(absGitDir, "rebase-apply"));
  items.push(mergeHead.ok || rebasing
    ? item("git-merge", "Merge / rebase state", "fail", rebasing ? "a rebase is in progress" : "a merge is in progress (MERGE_HEAD present)", "Finish or abort it (git merge --abort / git rebase --abort), then run again")
    : item("git-merge", "Merge / rebase state", "pass", "no merge or rebase in progress"));

  const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], dir);
  if (!upstream.ok || !upstream.stdout.trim()) {
    items.push(item("git-diverged", "Upstream divergence", "pass", "no upstream configured for this branch"));
    return;
  }
  const counts = await git(["rev-list", "--left-right", "--count", "HEAD...@{upstream}"], dir);
  const [ahead = 0, behind = 0] = counts.ok ? counts.stdout.trim().split(/\s+/).map(Number) : [];
  items.push(ahead > 0 && behind > 0
    ? item("git-diverged", "Upstream divergence", "warn", `local and upstream have diverged (${ahead} ahead, ${behind} behind)`, "Rebase or merge upstream first, or start anyway")
    : item("git-diverged", "Upstream divergence", "pass", behind > 0 ? `${behind} commit(s) behind upstream` : "in sync with upstream"));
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
  const d = await detect();
  const fix = `Install Podman or Docker (e.g. \`${PODMAN_SETUP.commands.arch}\` or \`${PODMAN_SETUP.commands.debian}\`), or switch the nodes to host isolation`;
  items.push(d.available
    ? item("container", "Container runtime", "pass", `${d.runtime ?? "container runtime"} available`)
    : item("container", "Container runtime", "fail", d.error ?? "no container runtime available", fix));
}

function mountCheck(deps: PreflightDeps, items: PreflightItem[]): void {
  const mounts = flattenGraph(deps.graph).graph.nodes.flatMap((n) => n.mounts ?? []);
  if (!mounts.length) {
    items.push(item("mounts", "Mounts", "pass", "no extra mounts"));
    return;
  }
  const canon = resolveCanonicalMounts(mounts);
  if (!canon.ok) {
    items.push(item("mounts", "Mounts", "fail", canon.error, "Fix or remove the offending mount on the node"));
    return;
  }
  const access = deps.access ?? ((p: string, writable: boolean) => {
    try { accessSync(p, writable ? constants.W_OK : constants.R_OK); return true; } catch { return false; }
  });
  const problems = canon.mounts
    .filter((m) => !access(m.path, m.mode === "rw"))
    .map((m) => `"${m.path}" is not ${m.mode === "rw" ? "writable" : "readable"}`);
  items.push(problems.length
    ? item("mounts", "Mounts", "fail", problems.slice(0, 3).join("; "), "Create the path or fix its permissions, or remove the mount")
    : item("mounts", "Mounts", "pass", `${canon.mounts.length} mount(s) exist and are usable`));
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
  for (const n of nodes) {
    const k = nodeKind(n);
    if (!modelKinds.has(k) && !k.startsWith("ext:")) continue;
    const ref = refFor(n);
    if (ref) byRef.set(ref, [...(byRef.get(ref) ?? []), n]);
  }
  if (!deps.models) {
    items.push(item("models", "Models", "warn", "model availability not checked (no model registry)", "Connect a model in Settings → Models, or start anyway"));
    return;
  }
  if (!byRef.size) {
    items.push(item("models", "Models", "fail", "no model connected for this graph's nodes", "Connect a model in Settings → Models"));
    return;
  }
  const available = await deps.models.getAvailable().catch(() => [] as PreflightModel[]);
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
