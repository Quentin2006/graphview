// Join-node helpers: group lookup, branch change summaries, merge planning and the fixed prompts.
// All git calls happen here through worktree.ts (engine-owned); agents never run git history commands.
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LaneAnalysis } from "../../shared/lanes.ts";
import type { WorkspaceMap } from "./workspaces.ts";
import { changedFiles, diffStat, mergeInto, snapshot } from "./worktree.ts";

/** Durable state of one join node, keyed by node id in RunDoc.joins. */
export type JoinState = {
  /** Fork group source (the id under RunDoc.forks). */
  source: string;
  /** Branches merged so far, in stable group order. Never merged twice after a restart. */
  merged: string[];
  /** Changed files for each merged branch (relative to the group's fork snapshot). */
  branchFiles: Record<string, string[]>;
  /** Conflicting paths reported by the last merge (empty when clean). */
  conflicts: string[];
  /** pick-one: the branch chosen by the agent or the user's answer. */
  picked: string | null;
  /** The resolver/picker conversation has been started for this merge state. */
  resolverStarted: boolean;
};

export const emptyJoinState = (source: string): JoinState => ({
  source, merged: [], branchFiles: {}, conflicts: [], picked: null, resolverStarted: false,
});

/** Find the fork group a join node belongs to. Validated graphs always have exactly one. */
export function groupForJoin(spaces: WorkspaceMap, nodeId: string) {
  return spaces.analysis.groups.find((g) => g.join === nodeId);
}

/** A fork group in the branch model: the fork branches feeding a join and their parent target. */
export interface BranchJoinGroup {
  /** The fork source node id. */
  source: string;
  /** Fork root ids, in graph order. */
  branches: string[];
  /** Target branch the join merges into (the fork source's target). */
  parentTarget: string;
  /** Branch names of the fork roots, keyed by root id. */
  branchNames: Record<string, string>;
}

/** Resolve the branch group feeding a join: walk each parent back to its nearest fork edge. */
export function branchGroupForJoin(graph: Graph, nodeId: string, analysis: LaneAnalysis, normalize: (base: string) => string): BranchJoinGroup | null {
  const forks = graph.edges.filter((e) => e.fork);
  const roots: string[] = [];
  const parents = graph.edges.filter((e) => e.to === nodeId).map((e) => e.from);
  for (const parent of parents) {
    const seen = new Set<string>();
    const stack = [parent];
    let found: string | undefined;
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const fork = forks.find((e) => e.to === id);
      if (fork) { found = fork.to; break; }
      stack.push(...graph.edges.filter((e) => e.to === id).map((e) => e.from));
    }
    if (found && !roots.includes(found)) roots.push(found);
  }
  if (!roots.length) return null;
  const first = forks.find((e) => e.to === roots[0])!;
  const sourceLane = analysis.lanes.find((l) => l.nodes.includes(first.from));
  const parentTarget = normalize(sourceLane?.target ?? `gv/${graph.name}`);
  return {
    source: first.from, branches: roots, parentTarget,
    branchNames: Object.fromEntries(roots.map((root) => [root, `gv/${graph.name}/f/${root}`])),
  };
}

/** Branch roots in a stable order: the group's declared (graph edge) order. */
export function branchRoots(group: NonNullable<ReturnType<typeof groupForJoin>>): string[] {
  return group.branches.map((b) => b.root);
}

/** One branch's diff against the group's fork snapshot, including fresh uncommitted edits. */
export async function branchChanges(repoDir: string, base: string, branchDir: string): Promise<{ changed: string[]; stat: string }> {
  const commit = await snapshot(branchDir);
  return { changed: await changedFiles(repoDir, base, commit), stat: await diffStat(repoDir, base, commit) };
}

/** Merge one branch into the parent workspace; returns the changed and conflicted paths. */
export async function mergeBranch(targetDir: string, base: string, branchDir: string) {
  return mergeInto(targetDir, base, await snapshot(branchDir));
}

/** Summary for a clean merge: which branches were applied and which files changed. */
export function joinSummary(state: JoinState): string {
  const files = [...new Set(Object.values(state.branchFiles).flat())].sort();
  return `Merged branches: ${state.merged.join(", ") || "(none)"}\nChanged files: ${files.join(", ") || "(none)"}`;
}

/** The Join's resolver/picker conversation gets its own fixed rules (no shell git, no history edits). */
export function joinInstructions(node: GraphNode, base: string): string {
  const mode = node.join?.mode ?? "merge-all";
  const extra = mode === "pick-one"
    ? `
# Join rules (pick-one)
- Use the branch worktree paths in your first message with the read tool to compare the proposals. Do not edit the worktrees.
- You MUST call ask_user(question, options) with the branch root ids as options when the choice is the user's, and follow the answer.
- Call pick_branch(branch, reason) exactly once with the chosen branch root id. It merges that branch into the parent workspace once and reports changed files and conflicts. If it reports conflicts, repair the conflicted files in the parent workspace with write/edit/bash before calling submit_output.
- Call submit_output(files, summary) to finish; files must be this node's declared outputs (they may be []). The app runs this node's check command, if any, in the parent workspace.`
    : `
# Join rules (merge-all)
- The engine has already applied the branches listed in your first message to the parent workspace. Conflict markers (if any) and the check failure are listed there too.
- Repair the conflicted files in the parent workspace with read/write/edit/bash; keep changes limited to the files in your contract. NEVER run git commit, merge, checkout or worktree commands.
- Call submit_output(files, summary) to finish; files must be this node's declared outputs (they may be []). The app runs this node's check command, if any, in the parent workspace.`;
  return `${base}${extra}`;
}

/** First message of a resolver conversation after a merge conflict or a failed check. */
export function resolverFirstMessage(args: {
  graph: Graph;
  node: GraphNode;
  state: JoinState;
  group: NonNullable<ReturnType<typeof groupForJoin>>;
  branchDirs: Record<string, string>;
  upstreamSummaries: string[];
  checkFailure: string | null;
  attempt: number;
}): string {
  const { graph, node, state, group, branchDirs, upstreamSummaries, checkFailure, attempt } = args;
  const changed = [...new Set(Object.values(state.branchFiles).flat())].sort();
  return `Node "${node.id}" — ${node.title} — of graph "${graph.name}" — Join resolver. This is run ${attempt}.

# Upstream handoffs
${upstreamSummaries.length ? upstreamSummaries.join("\n\n") : "- (none)"}

# Join context
- mode: ${node.join?.mode ?? "merge-all"}
- parent workspace: ${group.parentWorkspace}
- fork snapshot (merge base): ${state.source}
- branch root ids: ${branchRoots(group).join(", ")}
${Object.entries(branchDirs).map(([root, dir]) => `- branch ${root} worktree: ${dir}`).join("\n")}
- branches already merged: ${state.merged.join(", ") || "(none)"}
- changed files: ${changed.join(", ") || "(none)"}
- conflicted files: ${state.conflicts.join(", ") || "(none)"}
${checkFailure ? `\n# Check failure\n${checkFailure}` : ""}

# Your output contract
${node.output.files.map((f) => `- ${f}`).join("\n")}
Plus a written summary (pass it to submit_output).

${node.prompt ? `\n# Join instructions\n${node.prompt}\n` : ""}Resolve the conflicts (or the check failure), then call submit_output. Do the work now.`;
}

/** First message of a pick-one picker conversation. */
export function pickerFirstMessage(args: {
  graph: Graph;
  node: GraphNode;
  state: JoinState;
  group: NonNullable<ReturnType<typeof groupForJoin>>;
  branchDirs: Record<string, string>;
  changes: Record<string, { changed: string[]; stat: string }>;
  summaries: Record<string, string>;
  upstreamSummaries: string[];
  attempt: number;
}): string {
  const { graph, node, state, group, branchDirs, changes, summaries, upstreamSummaries, attempt } = args;
  const pickBy = node.join?.pickBy ?? "agent";
  return `Node "${node.id}" — ${node.title} — of graph "${graph.name}" — Join picker. This is run ${attempt}.

# Upstream handoffs
${upstreamSummaries.length ? upstreamSummaries.join("\n\n") : "- (none)"}

# Branches to choose from
${branchRoots(group).map((root) => `- root id: ${root}
  worktree: ${branchDirs[root]}
  upstream summary: ${summaries[root] ?? "(none)"}
  changed files: ${(changes[root]?.changed ?? []).join(", ") || "(none)"}
  diffstat: ${changes[root]?.stat ?? "(none)"}`).join("\n")}

# Selection rules
- ${pickBy === "user" ? "The USER picks: call ask_user with a question listing the branches and pass the branch root ids as the `options` array. Follow the answer exactly." : `Pick by these criteria: ${node.join?.criteria ?? "choose the best branch"}`}
- Call pick_branch(branch, reason) with the chosen branch root id and your reason. It merges exactly that branch into the parent workspace once.
- If pick_branch reports conflicts, repair them, then call submit_output(files, summary).

# Your output contract
${node.output.files.map((f) => `- ${f}`).join("\n")}
Plus a written summary (pass it to submit_output).

${node.prompt ? `\n# Join instructions\n${node.prompt}\n` : ""}Do the work now.`;
}
