// Per-node workspaces and the engine-owned fork preparation steps.
//
// "main" nodes work directly in projectDir. A branch node works in a detached worktree under
// <worktreeRoot>/<graph>/<source>/<root> (node ids are unique per graph, so nested branches get their own flat
// folder and never sit inside the outer branch's worktree). Every step is idempotent and recorded durably in the
// run doc (RunDoc.forks) right after it happens, so a restart reuses the snapshot and worktrees.
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { Graph } from "../../shared/types.ts";
import { analyzeWorkspaces, nodeKind, type WorkspaceAnalysis } from "../../shared/validate.ts";
import { addWorktree, gitInfo, linkDeps, removeWorktree, snapshot } from "./worktree.ts";

/** Durable fork record, keyed by the group's source node id. */
export type ForkRecord = {
  /** Commit object holding the source workspace's state at the fork point (the Join's merge base). */
  snapshot: string;
  /** Workspace folder the snapshot was taken from (the parent workspace the Join merges back into). */
  parentDir: string;
  /** Branch root id → absolute worktree folder; an entry exists only once the worktree has been created. */
  branches: Record<string, string>;
};
export type ForkDoc = Record<string, ForkRecord>;

export type WorkspaceMap = {
  workspaceOf: Record<string, string>;
  /** Absolute folder for every node. */
  dirOf: Record<string, string>;
  /** Absolute folder for a workspace id ("main" or a branch id). */
  folderOf: (workspace: string) => string;
  analysis: WorkspaceAnalysis;
};

/** Folder of a branch workspace id "<...>/<source>/<root>": <worktreeRoot>/<graph>/<source>/<root>. */
export function branchFolder(worktreeRoot: string, graph: string, workspace: string): string {
  const parts = workspace.split("/");
  return join(worktreeRoot, graph, ...parts.slice(-2));
}

/** Compute the workspace of every node and its folder. Use only on a validated graph. */
export function mapWorkspaces(graph: Graph, name: string, projectDir: string, worktreeRoot: string): WorkspaceMap {
  const analysis = analyzeWorkspaces(graph);
  const folderOf = (workspace: string) => workspace === "main" ? projectDir : branchFolder(worktreeRoot, name, workspace);
  const dirOf: Record<string, string> = {};
  for (const node of graph.nodes) dirOf[node.id] = folderOf(analysis.workspaceOf[node.id] ?? "main");
  return { workspaceOf: analysis.workspaceOf, dirOf, folderOf, analysis };
}

/** Engine check at run start: fork edges and milestones need the project to be a git repository. */
export async function requireGit(graph: Graph, projectDir: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const needsGit = graph.edges.some((e) => e.fork === true) || graph.nodes.some((n) => nodeKind(n) === "milestone");
  if (!needsGit) return { ok: true };
  const info = await gitInfo(projectDir);
  if (!info.ok) {
    return { ok: false, error: `Graph "${graph.name}" uses fork edges or milestones, which need the project folder to be a git repository (with git 2.40 or newer): ${info.error}` };
  }
  return { ok: true };
}

/** True while a done source's group still lacks a worktree for some branch. */
export function groupPending(group: WorkspaceAnalysis["groups"][number], doc: { nodes: Record<string, { status: string }>; forks: ForkDoc }): boolean {
  if (doc.nodes[group.source]?.status !== "done") return false;
  const rec = doc.forks[group.source];
  return group.branches.some((b) => !rec?.branches[b.root]);
}

/**
 * Snapshot every done fork source once and create its group's detached worktrees.
 * The quiet rule: a group whose source workspace still has another running node is left pending (the scheduler
 * must not start new nodes in that workspace meanwhile). `persist` durably records each step before the next.
 * Returns the source ids of the groups still pending.
 */
export async function prepareForkGroups(args: {
  graph: Graph;
  spaces: WorkspaceMap;
  nodes: Record<string, { status: string }>;
  forks: ForkDoc;
  persist: (source: string, rec: ForkRecord) => Promise<void>;
}): Promise<Set<string>> {
  const { graph, spaces, nodes } = args;
  const pending = new Set<string>();
  for (const group of spaces.analysis.groups) {
    if (!groupPending(group, { nodes, forks: args.forks })) continue;
    const sourceWs = spaces.workspaceOf[group.source] ?? "main";
    const busy = graph.nodes.some((n) => n.id !== group.source && nodes[n.id]?.status === "running" &&
      (spaces.workspaceOf[n.id] ?? "main") === sourceWs);
    if (busy) { pending.add(group.source); continue; }
    const parentDir = spaces.folderOf(sourceWs);
    // Step 1: snapshot the source workspace exactly once (a nested fork snapshots the branch's worktree).
    let rec: ForkRecord = args.forks[group.source]
      ? { ...args.forks[group.source]!, branches: { ...args.forks[group.source]!.branches } }
      : { snapshot: await snapshot(parentDir), parentDir, branches: {} };
    await args.persist(group.source, rec);
    const info = await gitInfo(parentDir);
    if (!info.ok) throw new Error(`cannot fork "${group.source}": ${info.error}`);
    // Step 2: one detached worktree per branch, each recorded as soon as it exists (addWorktree is idempotent).
    for (const branch of group.branches) {
      if (rec.branches[branch.root]) continue;
      const dir = spaces.folderOf(branch.workspace);
      await addWorktree(info.topLevel, dir, rec.snapshot);
      if (!existsSync(dir)) throw new Error(`fork worktree was not created at ${dir}`);
      await linkDeps(parentDir, dir);
      rec = { ...rec, branches: { ...rec.branches, [branch.root]: dir } };
      await args.persist(group.source, rec);
    }
  }
  return pending;
}

/**
 * Every group nested (at any depth) inside a group's branch workspaces, innermost first. A join of the outer group
 * must also remove leftover worktrees of nested groups whose branches never reached their own join.
 */
export function nestedGroups(group: WorkspaceAnalysis["groups"][number], spaces: WorkspaceMap): WorkspaceAnalysis["groups"] {
  const all = spaces.analysis.groups;
  const found: WorkspaceAnalysis["groups"] = [];
  const seen = new Set<string>();
  const visit = (parent: WorkspaceAnalysis["groups"][number]) => {
    const branchWorkspaces = new Set(parent.branches.map((b) => b.workspace));
    for (const g of all) {
      if (seen.has(g.source)) continue;
      if (!branchWorkspaces.has(spaces.workspaceOf[g.source] ?? "main")) continue;
      seen.add(g.source);
      found.push(g);
      visit(g);
    }
  };
  visit(group);
  return found.reverse();
}

/** Remove the worktrees recorded for a graph and its folder under worktreeRoot; safe to call twice. */
export async function removeGraphWorktrees(name: string, forks: ForkDoc, projectDir: string, worktreeRoot: string): Promise<void> {
  const info = await gitInfo(projectDir).catch(() => ({ ok: false as const, error: "" }));
  // Innermost first: a nested group's worktrees were created after (and from) the outer branch.
  const dirs = Object.values(forks).flatMap((rec) => Object.values(rec.branches)).reverse();
  for (const dir of dirs) {
    if (info.ok) await removeWorktree(info.topLevel, dir).catch(() => {});
  }
  await rm(join(worktreeRoot, name), { recursive: true, force: true }).catch(() => {});
  if (info.ok) await removeWorktree(info.topLevel, join(worktreeRoot, name, "__none__")).catch(() => {}); // prunes metadata
}
