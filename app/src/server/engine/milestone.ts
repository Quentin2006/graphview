// Milestone-node helpers: candidate files, prompts and approval text.
// The legacy host-isolation path keeps the commit-tool behavior for old graphs and tests.
// In the branch model (spec D) the milestone becomes the graph PR: see graphPr*Message below.
import { execFile } from "node:child_process";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
const execFileAsync = promisify(execFile);
import type { Graph, GraphNode, MilestoneSpec } from "../../shared/types.ts";

type RunNodes = Record<string, { status: string; outputFiles: string[] | null }>;

/** Files of this graph that are new or modified relative to HEAD (deletions count too). */
async function differingFromHead(projectDir: string, files: string[], all = false): Promise<string[]> {
  if (!files.length && !all) return [];
  const run = async (args: string[]) => {
    try {
      const { stdout } = await execFileAsync("git", args, { cwd: projectDir, maxBuffer: 32 * 1024 * 1024 });
      return stdout.split("\0").filter(Boolean);
    } catch {
      return [] as string[];
    }
  };
  const changed = await run(["diff", "--name-only", "-z", "HEAD", "--", ...files]);
  const untracked = await run(["ls-files", "--others", "--exclude-standard", "-z", "--", ...files]);
  const inProject = (f: string) => {
    const p = resolve(projectDir, f);
    return p === resolve(projectDir) || p.startsWith(resolve(projectDir) + sep);
  };
  return [...new Set([...changed, ...untracked])].filter(inProject).sort();
}

/** Candidate files a legacy milestone may commit. */
export async function candidateFiles(
  graph: Graph, nodes: RunNodes, projectDir: string, joinFiles: Record<string, string[]> = {}, scope: MilestoneSpec["scope"] = "graph",
): Promise<string[]> {
  if (scope === "working-tree") return differingFromHead(projectDir, [], true);
  const produced = graph.nodes
    .filter((n) => nodes[n.id]?.status === "done")
    .flatMap((n) => [...(nodes[n.id]?.outputFiles ?? []), ...(joinFiles[n.id] ?? [])]);
  return differingFromHead(projectDir, [...new Set(produced)].sort());
}

/** Legacy (host-isolation) milestone conversations: read + commit + submit_output. */
export function milestoneInstructions(node: GraphNode, base: string): string {
  return `${base}
# Milestone rules (fixed)
- You have only the read tool, the candidate-files list and commit(message, files). You have NO shell and NO write/edit tool; do not try to edit files.
- You may only commit files listed as candidates; commit rejects anything else. Several commits are allowed.
- Call commit(message, files) for each logical change. With approval enabled it waits in the user's inbox and an error result means the user denied it: choose another message/file set or finish.
- Call submit_output(files, summary) with files: [] when every commit is made (or when you decide no commit is needed).`;
}

export function milestoneFirstMessage(args: {
  graph: Graph;
  node: GraphNode;
  candidates: string[];
  summaries: string[];
  approve: boolean;
}): string {
  const { graph, node, candidates, summaries, approve } = args;
  return `Node "${node.id}" — ${node.title} — of graph "${graph.name}" — Milestone commit. This is run 1.

# Upstream handoffs
${summaries.length ? summaries.join("\n\n") : "- (none)"}

# Candidate files (${node.milestone?.scope === "working-tree" ? "working-tree paths that differ from HEAD, including deletions and untracked files" : "graph-produced outputs that differ from HEAD"}; scope: ${node.milestone?.scope ?? "graph"}; the only files commit accepts)
${candidates.length ? candidates.map((f) => `- ${f}`).join("\n") : "- (none: nothing to commit)"}
${approve ? "\n# Approval\nEach proposed commit is held in the user's inbox as \"milestone commit\"; it runs only after Allow. Deny returns an error you can react to.\n" : ""}
${node.prompt ? `\n# Commit-message guidance\n${node.prompt}\n` : ""}${candidates.length ? "Write commit message(s) and call commit(message, files). Then call submit_output(files: [], summary)." : "No candidate files: call submit_output(files: [], summary) without committing."} Do the work now.`;
}

/** Continuation message for a resumed legacy milestone. */
export function milestoneResumeMessage(args: { candidates: string[]; approve: boolean }): string {
  const { candidates, approve } = args;
  return `[Graphview] Continue where you left off and finish with submit_output.

# Current candidate files (recomputed; the only files commit accepts)
${candidates.length ? candidates.map((f) => `- ${f}`).join("\n") : "- (none: nothing to commit)"}
${approve ? "\n# Approval\nEach proposed commit is held in the user's inbox as \"milestone commit\"; it runs only after Allow. Deny returns an error you can react to.\n" : ""}`;
}

/** Text of the held inbox item: the proposed message and its exact file list. */
export function approvalText(message: string, files: string[]): string {
  return `${message}\n\nFiles:\n${files.map((f) => `- ${f}`).join("\n") || "- (none)"}`;
}

// --- branch model (spec D): milestones are the graph PR -------------------------------

/** Milestone conversations are read-only: they review the graph PR and submit, with no shell or write tool. */
export function graphPrInstructions(node: GraphNode, base: string): string {
  return `${base}
# Milestone rules (graph PR)
- The engine opens (or updates) the pull request from the graph branch into the base branch. You have no shell and no write/edit tool.
- Review the graph diff shown in your first message. Call submit_output(files: [], summary) when done reviewing; the engine runs the reviewer, then asks the user before merging the graph PR.
- The milestone scope option is ignored: the graph PR always contains every commit produced by this graph. Do not use a commit tool.`;
}

export function graphPrFirstMessage(args: {
  graph: Graph; node: GraphNode; candidates: string[]; summaries: string[]; approve: boolean;
  baseBranch?: string; graphBranch?: string; diffStat?: string;
}): string {
  const { graph, node, candidates, summaries, approve, baseBranch, graphBranch, diffStat } = args;
  return `Node "${node.id}" — ${node.title} — of graph "${graph.name}" — Milestone graph PR. This is run 1.

# Upstream handoffs
${summaries.length ? summaries.join("\n\n") : "- (none)"}

# Graph pull request
- head: ${graphBranch ?? `gv/${graph.name}/main`}
- base: ${baseBranch ?? "(the branch the project was on when the graph started)"}
- diff stat: ${diffStat || "(not yet available)"}
- produced files: ${candidates.length ? candidates.join(", ") : "(none)"}

# Approval
The engine holds the merge in your inbox; it merges only after Allow. Deny leaves the graph PR open. ${approve ? "(approve defaults to true for milestones in this model.)" : "The old approve:false setting does not bypass this gate."}
${node.prompt ? `\n# Milestone guidance\n${node.prompt}\n` : ""}Review the graph PR and call submit_output(files: [], summary). Do the work now.`;
}

/** Continuation message for a resumed graph-PR milestone. */
export function graphPrResumeMessage(args: {
  candidates: string[]; approve: boolean; baseBranch?: string; diffStat?: string;
}): string {
  const { candidates, baseBranch, diffStat } = args;
  return `[Graphview] Continue where you left off and finish with submit_output(files: [], summary).

# Current graph pull request
- base: ${baseBranch ?? "(unchanged)"}
- diff stat: ${diffStat || "(none)"}
- produced files: ${candidates.length ? candidates.join(", ") : "(none)"}
# Approval
The final merge into the base branch is held in your inbox for Allow/Deny.`;
}
