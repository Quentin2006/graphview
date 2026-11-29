// Milestone-node helpers: candidate files, prompts and approval text.
// Candidate files are the union of outputs recorded by done nodes of this graph that currently differ from HEAD.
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
/**
 * Candidate files a milestone may commit. Scope "graph" (default) limits candidates to graph-produced outputs
 * that differ from HEAD; "working-tree" takes every path in the project's main tree differing from HEAD
 * (deletions included) plus untracked, non-ignored files.
 */
export async function candidateFiles(
  graph: Graph, nodes: RunNodes, projectDir: string, joinFiles: Record<string, string[]> = {}, scope: MilestoneSpec["scope"] = "graph",
): Promise<string[]> {
  if (scope === "working-tree") return differingFromHead(projectDir, [], true);
  const produced = graph.nodes
    .filter((n) => nodes[n.id]?.status === "done")
    .flatMap((n) => [...(nodes[n.id]?.outputFiles ?? []), ...(joinFiles[n.id] ?? [])]);
  const unique = [...new Set(produced)].sort();
  return differingFromHead(projectDir, unique);
}

/** Milestone conversations are read-only; the only history-changing tool is `commit`. */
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

/** Continuation message for a resumed milestone: candidates can change between runs, so they are re-listed. */
export function milestoneResumeMessage(args: {
  candidates: string[];
  approve: boolean;
}): string {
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
