// Run preflight: read-only facts gathered before a graph starts, turned into ONE sheet of
// findings with fixes (feature A4). Pure: the engine gathers the facts, this module decides
// what they mean, so every rule is unit-tested without git, Podman or a model.
import type { PreflightFinding } from "../../shared/runstate.ts";

export type { PreflightFinding } from "../../shared/runstate.ts";

/** Everything the preflight looks at. Every field is optional: an absent fact is unknown, never a finding. */
export interface PreflightFacts {
  /** Declared mounts the shared validator refuses, per node. */
  mounts?: Array<{ node: string; problem: string }>;
  /** The project checkout has an unfinished merge (MERGE_HEAD). */
  mergeInProgress?: boolean;
  /** Uncommitted changes in the user's checkout (left out of the graph branch). */
  dirty?: boolean;
  /** Named base branch and how far the local checkout is behind its origin ref. */
  base?: { branch: string; behind: number };
  /** Nodes whose model cannot be resolved, plus the model metadata that was found. */
  models?: Array<{ node: string; ref?: string; problem?: string; contextWindow?: number; maxTokens?: number; inputBytes?: number }>;
  /** Mirrored token usage and the configured graph limits (0 = off). */
  budget?: { totalTokens: number; warnAt: number; stopAt: number };
}

/** Rough token estimate of a byte count (4 bytes per token is the usual English average). */
export const estimateTokens = (bytes: number): number => Math.ceil(bytes / 4);

/** The findings of these facts, in a stable order (blocks first inside each group). */
export function preflightFindings(facts: PreflightFacts): PreflightFinding[] {
  const out: PreflightFinding[] = [];
  for (const [i, m] of (facts.mounts ?? []).entries()) {
    out.push({
      id: `mount-${i}`, level: "block",
      title: `Unsafe mount on node "${m.node}"`,
      detail: `The graph declares an unsafe mount: ${m.problem}.`,
      fix: "Edit the node's mounts in the graph. Protected system directories, secret subtrees of your home directory and Graphview's own config directory cannot be mounted.",
    });
  }
  if (facts.mergeInProgress) out.push({
    id: "git-merge", level: "block",
    title: "Git merge in progress",
    detail: "The project checkout has a pending merge (MERGE_HEAD), so the graph branch would start from a half-merged tree.",
    fix: "Finish the merge (git commit) or abort it (git merge --abort) in the project, then run again.",
  });
  if (facts.dirty) out.push({
    id: "git-dirty", level: "warn",
    title: "Uncommitted changes in the project",
    detail: "They are left out of the graph branch, so the run does not see them.",
    fix: "Commit or stash them if the run should see them.",
  });
  if (facts.base && facts.base.behind > 0) out.push({
    id: "git-base-behind", level: "warn",
    title: `Base branch ${facts.base.branch} moved ahead`,
    detail: `origin/${facts.base.branch} is ${facts.base.behind} commit(s) ahead of your checkout.`,
    fix: "Pull or rebase before running so the graph starts from the latest base and its milestone PR merges cleanly.",
  });
  for (const [i, m] of (facts.models ?? []).entries()) {
    if (m.problem) out.push({
      id: `model-${i}`, level: "warn",
      title: "A node's model cannot start",
      detail: m.problem,
      fix: "Choose a model on the node or in Settings → Models.",
      action: "models",
    });
    if (m.ref && m.contextWindow && m.maxTokens && m.maxTokens > m.contextWindow) out.push({
      id: `model-limits-${i}`, level: "warn",
      title: `Model metadata for ${m.ref} is inconsistent`,
      detail: `Its maximum output (${m.maxTokens} tokens) exceeds its context window (${m.contextWindow} tokens).`,
      fix: "Correct the model's limits on its endpoint in Settings → Models.",
      action: "models",
    });
    if (m.ref && m.contextWindow && m.inputBytes) {
      const tokens = estimateTokens(m.inputBytes);
      if (tokens > m.contextWindow) out.push({
        id: `model-context-${i}`, level: "warn",
        title: `Node "${m.node}" input may not fit ${m.ref}`,
        detail: `Its declared input files are about ${tokens} tokens, more than the model's ${m.contextWindow}-token context window.`,
        fix: "Use a model with a larger context window or split the node's inputs.",
        action: "models",
      });
    }
  }
  const b = facts.budget;
  if (b && b.stopAt > 0 && b.totalTokens >= b.stopAt) out.push({
    id: "budget-stop", level: "warn",
    title: "Token budget already spent",
    detail: `This run used ${b.totalTokens} tokens, at or past the stop limit (${b.stopAt}); it will pause as soon as a node settles.`,
    fix: "Raise or disable the limit in Settings → Run limits, or reset the run.",
    action: "run-limits",
  });
  else if (b && b.warnAt > 0 && b.totalTokens >= b.warnAt) out.push({
    id: "budget-warn", level: "warn",
    title: "Token budget almost spent",
    detail: `This run used ${b.totalTokens} tokens, past the warning limit (${b.warnAt}).`,
    fix: "Raise the limit in Settings → Run limits if the run should continue.",
    action: "run-limits",
  });
  return out;
}

export const preflightBlocked = (findings: readonly PreflightFinding[]): boolean =>
  findings.some((f) => f.level === "block");

/** One plain-text line per finding: the error message of a refused start and the run notes. */
export const preflightText = (findings: readonly PreflightFinding[]): string =>
  findings.map((f) => `${f.title}: ${f.detail}${f.fix ? ` ${f.fix}` : ""}`).join("\n");
