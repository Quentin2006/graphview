// GitLab merge-request backend: thin REST client over the global fetch.
import { setTimeout as delay } from "node:timers/promises";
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

type GitLabMr = {
  iid?: unknown;
  web_url?: unknown;
  state?: unknown;
  sha?: unknown;
  source_branch?: unknown;
  target_branch?: unknown;
  merge_commit_sha?: unknown;
  squash_commit_sha?: unknown;
  detailed_merge_status?: unknown;
};

function toGraphPr(mr: GitLabMr, origin: ForgeOrigin): GraphPullRequest | null {
  const number = forgeNumber(mr.iid);
  const url = forgeUrl(mr.web_url, origin.webBase);
  const head = forgeSha(mr.sha);
  if (!number || !url || !head) return null;
  const state = mr.state === "merged" ? "MERGED" : mr.state === "closed" ? "CLOSED" : "OPEN";
  const merge = forgeSha(mr.merge_commit_sha) ?? forgeSha(mr.squash_commit_sha);
  return { number, url, state, headRefOid: head, mergeCommit: merge ? { oid: merge } : null };
}

export function createGitLabBackend(args: {
  origin: ForgeOrigin; token: string; fetch?: ForgeFetch; pollMs?: number;
}): ForgeBackend {
  const { origin, token, fetch = globalThis.fetch, pollMs = 1000 } = args;
  const base = `${origin.apiBase}/projects/${encodeURIComponent(origin.project)}/merge_requests`;
  const request = (path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}) =>
    forgeRequest({ fetch, url: `${base}${path}`, token, ...init });

  const readMr = async (path: string, signal?: AbortSignal): Promise<{ ok: true; mr: GitLabMr } | ErrorResult> => {
    const result = await request(path, { signal });
    if (!result.ok) return result;
    const parsed = forgeJson(result, "the GitLab merge request");
    if (!parsed.ok) return parsed;
    if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) return { ok: false, error: "cannot read the GitLab merge request" };
    return { ok: true, mr: parsed.value as GitLabMr };
  };

  const list = async (a: { base: string; head: string }): Promise<{ ok: true; prs: GraphPullRequest[] } | ErrorResult> => {
    const query = `?state=all&source_branch=${encodeURIComponent(a.head)}&target_branch=${encodeURIComponent(a.base)}`;
    const result = await request(query);
    if (!result.ok) return result;
    const parsed = forgeJson(result, "GitLab merge requests");
    if (!parsed.ok) return parsed;
    if (!Array.isArray(parsed.value)) return { ok: false, error: "cannot read GitLab merge requests" };
    const prs = (parsed.value as GitLabMr[])
      .filter((mr) => mr.source_branch === a.head && mr.target_branch === a.base)
      .map((mr) => toGraphPr(mr, origin))
      .filter((pr): pr is GraphPullRequest => pr !== null);
    return { ok: true, prs };
  };

  const waitForMerged = async (number: number, signal?: AbortSignal): Promise<{ ok: true; sha: string } | ErrorResult> => {
    let last = "unknown";
    for (let attempt = 0; attempt < 30; attempt++) {
      signal?.throwIfAborted();
      const current = await readMr(`/${number}`, signal);
      if (!current.ok) return current;
      const { mr } = current;
      if (typeof mr.detailed_merge_status === "string") last = mr.detailed_merge_status;
      if (mr.state === "merged") {
        const sha = forgeSha(mr.merge_commit_sha) ?? forgeSha(mr.squash_commit_sha);
        if (sha) return { ok: true, sha };
        return { ok: false, error: `GitLab merged MR !${number} without reporting a merge commit` };
      }
      await delay(pollMs, undefined, { signal });
    }
    return { ok: false, error: `GitLab did not report MR !${number} as merged (${last}).` };
  };

  return {
    kind: "gitlab",
    origin,
    findPr: async (a) => {
      const found = await list(a);
      if (!found.ok) return found;
      return { ok: true, pr: found.prs.find((pr) => pr.state === "MERGED" && pr.headRefOid === a.sha) ?? found.prs.find((pr) => pr.state === "OPEN") };
    },
    createPr: async (a) => {
      const result = await request("", {
        method: "POST",
        body: {
          source_branch: a.head, target_branch: a.base, title: a.title, description: a.body,
          squash: false, remove_source_branch: false,
        },
      });
      if (result.ok) {
        const parsed = forgeJson(result, "the created GitLab merge request");
        if (!parsed.ok) return parsed;
        const mr = parsed.value as GitLabMr;
        const number = forgeNumber(mr.iid);
        const url = forgeUrl(mr.web_url, origin.webBase);
        if (!number || !url) return { ok: false, error: "cannot read the created GitLab merge request" };
        return { ok: true, number, url };
      }
      // A retry after a crash may find the MR already created; re-find instead of failing.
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
      let last = "unknown";
      for (let attempt = 0; attempt < 30; attempt++) {
        a.signal?.throwIfAborted();
        const current = await readMr(`/${a.number}`, a.signal);
        if (!current.ok) return current;
        const { mr } = current;
        const status = typeof mr.detailed_merge_status === "string" ? mr.detailed_merge_status : "unknown";
        last = status;
        if (mr.state === "closed") return { ok: false, error: `Graph MR !${a.number} was closed.` };
        if (mr.state === "merged") {
          if (forgeSha(mr.sha) !== a.sha) return { ok: false, error: `GitLab merged MR !${a.number} at a different head.` };
          const merged = forgeSha(mr.merge_commit_sha) ?? forgeSha(mr.squash_commit_sha);
          if (merged) return { ok: true, merged };
        }
        if (forgeSha(mr.sha) === a.sha && mr.state !== "merged") {
          if (status === "mergeable") return { ok: true };
          if (status === "conflict" || status === "cannot_be_merged") {
            return { ok: false, error: `Graph MR !${a.number} is not mergeable. Reconcile it with the base branch before retrying.` };
          }
        }
        await delay(a.pollMs ?? pollMs, undefined, { signal: a.signal });
      }
      return { ok: false, error: `GitLab did not report a definite mergeable state for MR !${a.number} (${last}).` };
    },
    mergePr: async (a) => {
      const current = await readMr(`/${a.number}`, a.signal);
      if (!current.ok) return current;
      const { mr } = current;
      if (mr.state === "closed") return { ok: false, error: `Graph MR !${a.number} was closed.` };
      if (mr.state === "merged") {
        const sha = forgeSha(mr.merge_commit_sha) ?? forgeSha(mr.squash_commit_sha);
        return sha ? { ok: true, sha } : { ok: false, error: `GitLab merged MR !${a.number} without reporting a merge commit` };
      }
      if (forgeSha(mr.sha) !== a.expectedHead) {
        return { ok: false, error: `Graph MR !${a.number} moved to a new head; retry the milestone.` };
      }
      const status = typeof mr.detailed_merge_status === "string" ? mr.detailed_merge_status : "unknown";
      if (status !== "mergeable") return { ok: false, error: `Graph MR !${a.number} is not mergeable (${status}).` };
      const merged = await request(`/${a.number}/merge`, {
        method: "PUT",
        body: { sha: a.expectedHead, squash: false, should_remove_source_branch: false },
        signal: a.signal,
      });
      if (!merged.ok) return merged;
      return waitForMerged(a.number, a.signal);
    },
  };
}
