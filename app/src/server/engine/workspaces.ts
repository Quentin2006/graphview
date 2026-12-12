// Lane workspaces. Every node works in a lane clone under the engine data dir; sequential nodes
// in a lane share the clone and container. No detached worktrees are created in the user's repo.
import { existsSync } from "node:fs";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Graph } from "../../shared/types.ts";
import { analyzeLanes, type LaneAnalysis } from "../../shared/lanes.ts";
import { analyzeWorkspaces } from "../../shared/validate.ts";
import { ensureGraphBranch, type GitRunner } from "./gitflow.ts";
import { projectId } from "./paths.ts";
import { DOCKER_SETUP, PODMAN_SETUP, resolveRuntime, type CliRunner, type ResolvedRuntime } from "./podman.ts";
import type { ContainerRuntimeSetting } from "../../shared/settings.ts";

export type ForkRecord = { snapshot: string; parentDir: string; branches: Record<string, string> };
export type ForkDoc = Record<string, ForkRecord>;

export type WorkspaceMap = {
  /** Node id → lane id (replaces the old "main"/branch workspace id). */
  workspaceOf: Record<string, string>;
  /** Node id → absolute lane clone directory. */
  dirOf: Record<string, string>;
  /** Lane id → absolute lane clone directory. */
  folderOf: (workspace: string) => string;
  /** Lanes plus the legacy fork-group view used by join.ts. */
  analysis: LaneAnalysis & { groups: ReturnType<typeof analyzeWorkspaces>["groups"] };
  lanesDir: string;
};

/** Permanent record of the graph's lane setup, written once at run start. */
export type GraphSetup = {
  ok: true;
  branch: string;
  head: string;
  created: boolean;
  dirty: boolean;
  lanes: LaneAnalysis;
  notes: string[];
} | { ok: false; error: string };

export const laneRoot = (dataDir: string, projectDir: string): string =>
  join(dataDir, "lanes", projectId(projectDir));

/** Lane directory: <dataDir>/lanes/<project hash>/<graph>/<lane>. */
export function laneDir(dataDir: string, projectDir: string, graph: string, lane: string): string {
  return join(laneRoot(dataDir, projectDir), graph, lane);
}

/** Compute lanes and their folders for a validated graph. */
export function mapWorkspaces(graph: Graph, _name: string, projectDir: string, dataDir: string): WorkspaceMap {
  const analysis = { ...analyzeLanes(graph), groups: analyzeWorkspaces(graph).groups };
  const folderOf = (lane: string) => laneDir(dataDir, projectDir, graph.name, lane);
  const dirOf: Record<string, string> = {};
  for (const id of Object.keys(analysis.laneOf)) dirOf[id] = folderOf(analysis.laneOf[id]!);
  return { workspaceOf: analysis.laneOf, dirOf, folderOf, analysis, lanesDir: laneRoot(dataDir, projectDir) };
}

/**
 * Run-start gate: every graph needs git, the gv branch is created (never touching the user's checkout),
 * and a graph with container nodes needs Podman. Lane branches are created lazily at dispatch.
 * Injection keeps unit tests independent of both CLIs.
 */
export async function setupGraph(args: {
  graph: Graph;
  projectDir: string;
  dataDir: string;
  gitRunner?: GitRunner;
  podmanRunner?: CliRunner;
  /** The global containerRuntime setting; defaults to "auto" (Podman, else Docker). */
  containerRuntime?: ContainerRuntimeSetting;
}): Promise<GraphSetup> {
  const { graph, projectDir, dataDir } = args;
  const git = await ensureGraphBranch({ hostRepo: projectDir, graph: graph.name, ...(args.gitRunner ? { runner: args.gitRunner } : {}) });
  if (!git.ok) return git;
  const notes: string[] = [];
  if (git.dirty) notes.push(`Uncommitted changes in the user's checkout were left out of ${git.branch}.`);
  const lanes = analyzeLanes(graph);
  // A container runtime is required only when a node actually needs a container.
  if (graph.nodes.some((n) => (n.kind === undefined || n.kind === "agent" || n.kind === "join") && n.isolation !== "host")) {
    const selected = args.containerRuntime ?? "auto";
    const resolved = await resolveRuntime(selected, args.podmanRunner ? { runner: args.podmanRunner } : {});
    if (!resolved.ok) return { ok: false, error: runtimeSetupInstructions(selected, resolved) };
  }
  // Create the lane root once; individual clones are created lazily when a lane's first node starts.
  try { await mkdir(laneRoot(dataDir, projectDir), { recursive: true }); }
  catch (e) { return { ok: false, error: `cannot create lane directory: ${(e as Error).message}` }; }
  return { ok: true, branch: git.branch, head: git.head, created: git.created, dirty: git.dirty, lanes, notes };
}

/** Install/start instructions for the run gate: the selected runtime's block, both when "auto" has neither. */
export function runtimeSetupInstructions(selected: ContainerRuntimeSetting, resolved: Extract<ResolvedRuntime, { ok: false }>): string {
  const blocks: string[] = [];
  if (selected !== "docker" && !resolved.podman.available) {
    blocks.push([
      "Podman is not installed. Install it with one of:",
      `  Arch: ${PODMAN_SETUP.commands.arch}`,
      `  Debian/Ubuntu: ${PODMAN_SETUP.commands.debian}`,
      `  Fedora: ${PODMAN_SETUP.commands.fedora}`,
      `  macOS: ${PODMAN_SETUP.commands.macos}`,
      PODMAN_SETUP.rootlessHint,
    ].join("\n"));
  }
  if (selected !== "podman" && resolved.docker && !resolved.docker.available) {
    blocks.push([
      `Docker is not available${resolved.docker.error ? `: ${resolved.docker.error}` : ""}. Install it with one of:`,
      `  Arch: ${DOCKER_SETUP.commands.arch}`,
      `  Debian/Ubuntu: ${DOCKER_SETUP.commands.debian}`,
      `  Fedora: ${DOCKER_SETUP.commands.fedora}`,
      `  macOS: ${DOCKER_SETUP.commands.macos}`,
      DOCKER_SETUP.daemonHint,
      DOCKER_SETUP.securityHint,
    ].join("\n"));
  }
  return blocks.join("\n\n") || resolved.error;
}

/** Kept for callers that still ask: git is always needed now (every node gets a clone). */
export async function requireGit(graph: Graph, projectDir: string, gitRunner?: GitRunner): Promise<{ ok: true } | { ok: false; error: string }> {
  const info = await ensureGraphBranch({ hostRepo: projectDir, graph: graph.name, ...(gitRunner ? { runner: gitRunner } : {}) });
  return info.ok ? { ok: true } : info;
}

/** Historical gate: only fork graphs and milestones needed git, and plain folders were fine otherwise. */
export async function legacyRequireGit(graph: Graph, projectDir: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const needsGit = graph.edges.some((e) => e.fork === true) || graph.nodes.some((n) => legacyNodeKind(n) === "milestone");
  if (!needsGit) return { ok: true };
  const info = await legacyGitInfo(projectDir);
  return info.ok ? { ok: true } : { ok: false, error: `Graph "${graph.name}" uses fork edges or milestones, which need the project folder to be a git repository (with git 2.40 or newer): ${info.error}` };
}

/** Forks are git branches now; there are no snapshots/worktrees to prepare. */
export async function prepareForkGroups(): Promise<Set<string>> { return new Set(); }
export function nestedGroups(): Array<{ source: string; join: string; branches: Array<{ root: string; workspace: string }> }> { return []; }

/** Delete one graph's lane clones (Finish / forgetGraph). */
export async function removeGraphLanes(dataDir: string, projectDir: string, name: string): Promise<void> {
  await rm(join(laneRoot(dataDir, projectDir), name), { recursive: true, force: true }).catch(() => {});
}

/** True when a lane clone already exists. */
export function laneExists(dir: string): boolean { return existsSync(join(dir, ".git")); }

// ---- legacy worktree workspace map (test mode only) -----------------------------------
// Old run suites exercise classify()/locks/fork worktrees on plain folders. Production lanes
// never use this path; testMode's host default keeps those suites meaningful and green.
import { analyzeWorkspaces as analyzeLegacyWorkspaces, nodeKind as legacyNodeKind, type WorkspaceAnalysis as LegacyWorkspaceAnalysis } from "../../shared/validate.ts";
import { addWorktree, gitInfo as legacyGitInfo, linkDeps, removeWorktree, snapshot } from "./worktree.ts";
import { rm as rmLegacy } from "node:fs/promises";
import { join as joinLegacy } from "node:path";

export type LegacyMap = {
  workspaceOf: Record<string, string>;
  dirOf: Record<string, string>;
  folderOf: (workspace: string) => string;
  analysis: LegacyWorkspaceAnalysis;
};

export function legacyBranchFolder(worktreeRoot: string, graph: string, workspace: string): string {
  const parts = workspace.split("/");
  return joinLegacy(worktreeRoot, graph, ...parts.slice(-2));
}

export function mapLegacyWorkspaces(graph: Graph, name: string, projectDir: string, worktreeRoot: string): LegacyMap {
  const analysis = analyzeLegacyWorkspaces(graph);
  const folderOf = (workspace: string) => workspace === "main" ? projectDir : legacyBranchFolder(worktreeRoot, name, workspace);
  const dirOf: Record<string, string> = {};
  for (const node of graph.nodes) dirOf[node.id] = folderOf(analysis.workspaceOf[node.id] ?? "main");
  return { workspaceOf: analysis.workspaceOf, dirOf, folderOf, analysis };
}

export function legacyGroupPending(group: LegacyWorkspaceAnalysis["groups"][number], doc: { nodes: Record<string, { status: string }>; forks: ForkDoc }): boolean {
  if (doc.nodes[group.source]?.status !== "done") return false;
  const rec = doc.forks[group.source];
  return group.branches.some((b) => !rec?.branches[b.root]);
}

export async function prepareLegacyForkGroups(args: {
  graph: Graph;
  spaces: LegacyMap;
  nodes: Record<string, { status: string }>;
  forks: ForkDoc;
  persist: (source: string, rec: ForkRecord) => Promise<void>;
}): Promise<Set<string>> {
  const { graph, spaces, nodes } = args;
  const pending = new Set<string>();
  for (const group of spaces.analysis.groups) {
    if (!legacyGroupPending(group, { nodes, forks: args.forks })) continue;
    const sourceWs = spaces.workspaceOf[group.source] ?? "main";
    const busy = graph.nodes.some((n) => n.id !== group.source && nodes[n.id]?.status === "running" &&
      (spaces.workspaceOf[n.id] ?? "main") === sourceWs);
    if (busy) { pending.add(group.source); continue; }
    const parentDir = spaces.folderOf(sourceWs);
    let rec: ForkRecord = args.forks[group.source]
      ? { ...args.forks[group.source]!, branches: { ...args.forks[group.source]!.branches } }
      : { snapshot: await snapshot(parentDir), parentDir, branches: {} };
    await args.persist(group.source, rec);
    const info = await legacyGitInfo(parentDir);
    if (!info.ok) throw new Error(`cannot fork "${group.source}": ${info.error}`);
    for (const branch of group.branches) {
      if (rec.branches[branch.root]) continue;
      const dir = spaces.folderOf(branch.workspace);
      await addWorktree(info.topLevel, dir, rec.snapshot);
      await linkDeps(parentDir, dir);
      rec = { ...rec, branches: { ...rec.branches, [branch.root]: dir } };
      await args.persist(group.source, rec);
    }
  }
  return pending;
}

export function legacyNestedGroups(group: LegacyWorkspaceAnalysis["groups"][number], spaces: LegacyMap): LegacyWorkspaceAnalysis["groups"] {
  const all = spaces.analysis.groups;
  const found: LegacyWorkspaceAnalysis["groups"] = [];
  const seen = new Set<string>();
  const visit = (parent: LegacyWorkspaceAnalysis["groups"][number]) => {
    const branchWorkspaces = new Set(parent.branches.map((b) => b.workspace));
    for (const g of all) {
      if (seen.has(g.source) || !branchWorkspaces.has(spaces.workspaceOf[g.source] ?? "main")) continue;
      seen.add(g.source);
      found.push(g);
      visit(g);
    }
  };
  visit(group);
  return found.reverse();
}

export async function removeLegacyWorktrees(name: string, forks: ForkDoc, projectDir: string, worktreeRoot: string): Promise<void> {
  const info = await legacyGitInfo(projectDir).catch(() => ({ ok: false as const, error: "" }));
  const dirs = Object.values(forks).flatMap((rec) => Object.values(rec.branches)).reverse();
  if (info.ok) for (const dir of dirs) await removeWorktree(info.topLevel, dir).catch(() => {});
  await rmLegacy(joinLegacy(worktreeRoot, name), { recursive: true, force: true }).catch(() => {});
}
