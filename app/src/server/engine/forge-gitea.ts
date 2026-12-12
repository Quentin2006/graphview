// Gitea/Forgejo pull-request backend: thin REST client over the global fetch.
import { setTimeout as delay } from "node:timers/promises";
import type { GitRunner } from "./gitflow.ts";
import { systemGitRunner } from "./gitflow.ts";
import {
  forgeJson,
  forgeNumber,
  forgeRequest,
  forgeSha,
  forgeUrl,
  type ErrorResult,
  type ForgeBackend,
  type ForgeFetch,
  type ForgeOrigin,
  type GraphPullRequest,
} from "./forge.ts";

type GiteaPr = {
  number?: unknown;
  html_url?: unknown;
  state?: unknown;
  merged?: unknown;
  merge_commit_sha?: unknown;
  mergeable?: unknown;
  has_conflicts?: unknown;
  head?: { sha?: unknown; ref?: unknown } | null;
  base?: { ref?: unknown } | null;
};

/**
 * A branch name safe to hand to git: the check-ref-format rules, so a forge
 * cannot inject an option or a revision expression into argv.
 */
export function isValidRefName(ref: string): boolean {
  if (!ref || ref === "@" || ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".")) return false;
  if (ref.includes("..") || ref.includes("//") || ref.includes("@{") || ref.includes("\\") || ref.includes("[")) return false;
  if (/[\u0000-\u0020\u007f~^:?*]/.test(ref)) return false;
  return ref.split("/").every((part) => part.length > 0 && !part.startsWith(".") && !part.endsWith(".lock"));
}

function toGraphPr(pr: GiteaPr, origin: ForgeOrigin): GraphPullRequest | null {
  const number = forgeNumber(pr.number);
  const url = forgeUrl(pr.html_url, origin.webBase);
  const head = forgeSha(pr.head?.sha);
  if (!number || !url || !head) return null;
  const state = pr.merged === true ? "MERGED" : pr.state === "closed" ? "CLOSED" : "OPEN";
  const merge = forgeSha(pr.merge_commit_sha);
  return { number, url, state, headRefOid: head, mergeCommit: merge ? { oid: merge } : null };
}

export function createGiteaBackend(args: {
  origin: ForgeOrigin; token: string; fetch?: ForgeFetch; pollMs?: number;
  hostRepo?: string; gitRunner?: GitRunner;
}): ForgeBackend {
  const { origin, token, fetch = globalThis.fetch, pollMs = 1000, hostRepo, gitRunner = systemGitRunner } = args;
  const [owner, repo] = origin.project.split("/");
  const base = `${origin.apiBase}/repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}/pulls`;
  const request = (path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}) =>
    forgeRequest({ fetch, url: `${base}${path}`, token, tokenHeader: "bearer", ...init });

  const readPr = async (path: string, signal?: AbortSignal): Promise<{ ok: true; pr: GiteaPr } | ErrorResult> => {
    const result = await request(path, { signal });
    if (!result.ok) return result;
    const parsed = forgeJson(result, "the Gitea pull request");
    if (!parsed.ok) return parsed;
    if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) return { ok: false, error: "cannot read the Gitea pull request" };
    return { ok: true, pr: parsed.value as GiteaPr };
  };

  const list = async (a: { base: string; head: string }): Promise<{ ok: true; prs: GraphPullRequest[] } | ErrorResult> => {
    // shortcut: only the first 50 pulls are searched; page through when a repo exceeds that.
    const result = await request("?state=all&limit=50");
    if (!result.ok) return result;
    const parsed = forgeJson(result, "Gitea pull requests");
    if (!parsed.ok) return parsed;
    if (!Array.isArray(parsed.value)) return { ok: false, error: "cannot read Gitea pull requests" };
    const prs = (parsed.value as GiteaPr[])
      .filter((pr) => pr.base?.ref === a.base && pr.head?.ref === a.head)
      .map((pr) => toGraphPr(pr, origin))
      .filter((pr): pr is GraphPullRequest => pr !== null);
    return { ok: true, prs };
  };

  const waitForMerged = async (number: number, signal?: AbortSignal): Promise<{ ok: true; sha: string } | ErrorResult> => {
    let last: GiteaPr = {};
    for (let attempt = 0; attempt < 30; attempt++) {
      signal?.throwIfAborted();
      const current = await readPr(`/${number}`, signal);
      if (!current.ok) return current;
      last = current.pr;
      if (last.merged === true) {
        const sha = forgeSha(last.merge_commit_sha);
        if (sha) return { ok: true, sha };
        return recoverMergedSha(last, number);
      }
      if (last.state === "closed") return { ok: false, error: `Graph PR #${number} was closed.` };
      await delay(pollMs, undefined, { signal });
    }
    return { ok: false, error: `Gitea did not report PR #${number} as merged (mergeable: ${String(last.mergeable)}).` };
  };

  // Gitea can report merged without a merge SHA. The base tip may already
  // contain other PRs, so record only the merge commit that actually introduced
  // this PR's head; fail closed when there is no such commit (for example a
  // squash merge).
  const recoverMergedSha = async (pr: GiteaPr, number: number): Promise<{ ok: true; sha: string } | ErrorResult> => {
    const baseRef = typeof pr.base?.ref === "string" ? pr.base.ref : null;
    const head = forgeSha(pr.head?.sha);
    if (hostRepo && baseRef && head && isValidRefName(baseRef)) {
      const tracked = `refs/remotes/origin/${baseRef}`;
      const fetched = await gitRunner(["fetch", "origin", `refs/heads/${baseRef}:${tracked}`], hostRepo);
      const tip = fetched.ok ? await gitRunner(["rev-parse", tracked], hostRepo) : fetched;
      const tipSha = tip.ok ? forgeSha(tip.stdout.trim()) : null;
      if (tipSha) {
        // Walk the merges on the ancestry path from head to tip and take the one
        // that actually has head as a parent; a later merge of another PR is not
        // this PR's merge commit.
        const merges = await gitRunner(["rev-list", "--ancestry-path", "--merges", "--reverse", `${head}..${tipSha}`], hostRepo);
        for (const raw of merges.ok ? merges.stdout.trim().split("\n") : []) {
          const candidate = forgeSha(raw);
          if (!candidate) continue;
          const parents = await gitRunner(["rev-list", "--parents", "-n", "1", candidate], hostRepo);
          const shas = parents.ok ? parents.stdout.trim().split(/\s+/).slice(1) : [];
          if (shas.includes(head)) return { ok: true, sha: candidate };
        }
      }
    }
    return { ok: false, error: `Gitea merged PR #${number} without reporting a merge commit; retry to pick it up from the base branch.` };
  };

  return {
    kind: "gitea",
    origin,
    findPr: async (a) => {
      const found = await list(a);
      if (!found.ok) return found;
      return { ok: true, pr: found.prs.find((pr) => pr.state === "MERGED" && pr.headRefOid === a.sha) ?? found.prs.find((pr) => pr.state === "OPEN") };
    },
    createPr: async (a) => {
      const result = await request("", {
        method: "POST",
        body: { title: a.title, body: a.body, head: a.head, base: a.base },
      });
      if (result.ok) {
        const parsed = forgeJson(result, "the created Gitea pull request");
        if (!parsed.ok) return parsed;
        const pr = parsed.value as GiteaPr;
        const number = forgeNumber(pr.number);
        const url = forgeUrl(pr.html_url, origin.webBase);
        if (!number || !url) return { ok: false, error: "cannot read the created Gitea pull request" };
        return { ok: true, number, url };
      }
      // A retry after a crash may find the PR already created; re-find instead of failing.
      if (result.status === 409 || result.status === 422) {
        const existing = await list(a);
        if (existing.ok) {
          const open = existing.prs.find((pr) => pr.state === "OPEN");
          if (open) return { ok: true, number: open.number, url: open.url };
        }
      }
      return result;
    },
    waitMergeable: async (a) => {
      let last: GiteaPr = {};
      for (let attempt = 0; attempt < 30; attempt++) {
        a.signal?.throwIfAborted();
        const current = await readPr(`/${a.number}`, a.signal);
        if (!current.ok) return current;
        last = current.pr;
        if (last.merged === true) {
          if (forgeSha(last.head?.sha) !== a.sha) return { ok: false, error: `Gitea merged PR #${a.number} at a different head.` };
          const merged = forgeSha(last.merge_commit_sha);
          if (merged) return { ok: true, merged };
          const recovered = await recoverMergedSha(last, a.number);
          return recovered.ok ? { ok: true, merged: recovered.sha } : recovered;
        }
        if (last.state === "closed") return { ok: false, error: `Graph PR #${a.number} was closed.` };
        if (forgeSha(last.head?.sha) === a.sha) {
          if (last.has_conflicts === true) return { ok: false, error: `Graph PR #${a.number} is not mergeable. Reconcile it with the base branch before retrying.` };
          if (last.mergeable === true) return { ok: true };
        }
        await delay(a.pollMs ?? pollMs, undefined, { signal: a.signal });
      }
      return { ok: false, error: `Gitea did not report a definite mergeable state for PR #${a.number} (mergeable: ${String(last.mergeable)}).` };
    },
    mergePr: async (a) => {
      const current = await readPr(`/${a.number}`, a.signal);
      if (!current.ok) return current;
      const { pr } = current;
      if (pr.merged === true) {
        const sha = forgeSha(pr.merge_commit_sha);
        return sha ? { ok: true, sha } : recoverMergedSha(pr, a.number);
      }
      if (pr.state === "closed") return { ok: false, error: `Graph PR #${a.number} was closed.` };
      if (forgeSha(pr.head?.sha) !== a.expectedHead) return { ok: false, error: `Graph PR #${a.number} moved to a new head; retry the milestone.` };
      if (pr.has_conflicts === true) return { ok: false, error: `Graph PR #${a.number} is not mergeable. Reconcile it with the base branch before retrying.` };
      if (pr.mergeable !== true) return { ok: false, error: `Graph PR #${a.number} is not mergeable (mergeable: ${String(pr.mergeable)}).` };
      // shortcut: head_commit_id is not sent because older Gitea instances reject it; the
      // fresh head check above is not atomic. Upgrade when the minimum version documents it.
      const merged = await request(`/${a.number}/merge`, {
        method: "POST",
        body: { Do: "merge", delete_branch_after_merge: false },
        signal: a.signal,
      });
      if (!merged.ok) return merged;
      return waitForMerged(a.number, a.signal);
    },
  };
}
