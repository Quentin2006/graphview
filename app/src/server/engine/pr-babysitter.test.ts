import { describe, expect, it, vi } from "vitest";
import {
  PR_BABYSITTER_MAX_BATCH_CHARS,
  PR_BABYSITTER_MAX_BODY_CHARS,
  PR_BABYSITTER_MAX_EVENTS_PER_POLL,
  fetchPrBabysitterEvents,
  pollPrBabysitter,
  prBabysitterMessage,
  startPrBabysitter,
  trimPrBody,
  type PrBabysitterTarget,
} from "./pr-babysitter.ts";
import type { GhRunner } from "./github.ts";

const target: PrBabysitterTarget = { graph: "g", number: 42, url: "https://github.com/o/r/pull/42", headSha: "abc" };

function ghWith(payload: unknown): { runner: GhRunner; calls: string[][] } {
  const calls: string[][] = [];
  const runner: GhRunner = async (argv) => {
    calls.push(argv);
    return { ok: true, code: 0, stdout: JSON.stringify(payload), stderr: "" };
  };
  return { runner, calls };
}

const payload = {
  state: "OPEN",
  headRefOid: "abc",
  reviews: [
    { author: { login: "rev" }, body: "please fix the null check", state: "CHANGES_REQUESTED", submittedAt: "2026-01-01T00:00:00Z" },
    { author: { login: "bot" }, body: "   ", state: "COMMENTED", submittedAt: "2026-01-01T00:01:00Z" },
  ],
  comments: [
    { author: { login: "human" }, body: "top-level note", createdAt: "2026-01-01T00:02:00Z" },
  ],
  statusCheckRollup: [
    { __typename: "CheckRun", name: "Vitest coverage", conclusion: "FAILURE", detailsUrl: "https://github.com/o/r/actions/runs/1" },
    { __typename: "CheckRun", name: "Typecheck and build", conclusion: "SUCCESS", detailsUrl: "https://github.com/o/r/actions/runs/2" },
    { __typename: "StatusContext", name: "ci/pending", state: "PENDING", targetUrl: "https://example.com/job" },
    null,
  ],
};

describe("fetchPrBabysitterEvents", () => {
  it("reads review text, top-level comments and failed checks from gh pr view; passing/pending checks are ignored", async () => {
    const gh = ghWith(payload);
    const result = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: gh.runner });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(gh.calls[0]).toEqual(["pr", "view", "42", "--json", "state,headRefOid,reviews,comments,statusCheckRollup"]);
    expect(result.events.map((e) => e.kind)).toEqual(["review", "comment", "ci-failure"]);
    expect(result.events[0]?.text).toContain("@rev");
    expect(result.events[0]?.text).toContain("please fix the null check");
    expect(result.events[2]?.text).toContain("Vitest coverage");
    expect(result.events[2]?.text).toContain("https://github.com/o/r/actions/runs/1");
    expect(result.events.some((e) => e.text.includes("Typecheck"))).toBe(false);
  });

  it("fetches inline file/line review comments from the REST comments endpoint under their own kind", async () => {
    const calls: string[][] = [];
    const inline = [
      { body: "inline note", path: "src/a.ts", line: 12, user: { login: "rev2" }, created_at: "2026-01-01T00:03:00Z" },
      { body: "old-side note", path: "src/b.ts", original_line: 7, user: { login: "rev3" }, created_at: "2026-01-01T00:04:00Z" },
      { body: "   ", path: "src/c.ts", line: 1, user: { login: "rev4" }, created_at: "2026-01-01T00:05:00Z" },
    ];
    const runner: GhRunner = async (argv) => {
      calls.push(argv);
      return { ok: true, code: 0, stdout: JSON.stringify(argv[0] === "api" ? inline : payload), stderr: "" };
    };
    const result = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(calls[1]).toEqual(["api", "repos/{owner}/{repo}/pulls/42/comments?per_page=100"]);
    const inlineEvents = result.events.filter((e) => e.kind === "review-comment");
    expect(inlineEvents.map((e) => e.text)).toEqual([
      "Review comment by @rev2 on src/a.ts:12:\ninline note",
      "Review comment by @rev3 on src/b.ts:7:\nold-side note",
    ]);
  });

  it("fails the whole fetch when the inline-comments call fails, instead of silently dropping that feedback", async () => {
    const runner: GhRunner = async (argv) => argv[0] === "api"
      ? { ok: false, code: 1, stdout: "", stderr: "api boom" }
      : { ok: true, code: 0, stdout: JSON.stringify(payload), stderr: "" };
    const result = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("api boom");
  });

  it("gives the same comment delivered twice the same dedupe key, and collapses repeats inside one payload", async () => {
    const doubled = { ...payload, comments: [payload.comments[0], payload.comments[0]] };
    const a = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith(payload).runner });
    const b = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith(doubled).runner });
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(b.events.filter((e) => e.kind === "comment")).toHaveLength(1);
    expect(b.events.find((e) => e.kind === "comment")?.key).toBe(a.events.find((e) => e.kind === "comment")?.key);
  });

  it("a new push to the PR head makes the same named CI failure a new event", async () => {
    const pushed = { ...payload, headRefOid: "def" };
    const before = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith(payload).runner });
    const after = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith(pushed).runner });
    expect(before.ok && after.ok).toBe(true);
    if (!before.ok || !after.ok) return;
    expect(after.events.find((e) => e.kind === "ci-failure")?.key)
      .not.toBe(before.events.find((e) => e.kind === "ci-failure")?.key);
  });

  it("returns no events when the PR is no longer open, and an error when gh fails", async () => {
    const closed = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith({ ...payload, state: "MERGED" }).runner });
    expect(closed).toEqual({ ok: true, open: false, events: [] });
    const failing: GhRunner = async () => ({ ok: false, code: 1, stdout: "", stderr: "gh boom" });
    const failed = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: failing });
    expect(failed.ok).toBe(false);
  });

  it("trims long bodies instead of steering the whole comment into the node", async () => {
    const long = "x".repeat(PR_BABYSITTER_MAX_BODY_CHARS + 500);
    const trimmed = trimPrBody(long);
    expect(trimmed.length).toBeLessThanOrEqual(PR_BABYSITTER_MAX_BODY_CHARS + 40);
    expect(trimmed).toContain("truncated");
    const gh = ghWith({ ...payload, comments: [{ author: { login: "human" }, body: long, createdAt: "2026-01-01T00:02:00Z" }] });
    const result = await fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: gh.runner });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.events.find((e) => e.kind === "comment")?.text.length).toBeLessThan(PR_BABYSITTER_MAX_BODY_CHARS + 200);
  });
});

describe("pollPrBabysitter", () => {
  function deps(over: Partial<Parameters<typeof pollPrBabysitter>[0]> = {}) {
    const claimed = new Set<string>();
    const delivered: string[] = [];
    return {
      claimed, delivered,
      poll: {
        fetchEvents: async () => fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith(payload).runner }),
        claim: async (_t: PrBabysitterTarget, key: string) => { if (claimed.has(key)) return false; claimed.add(key); return true; },
        unclaim: async (_t: PrBabysitterTarget, key: string) => { claimed.delete(key); },
        deliver: async (_t: PrBabysitterTarget, text: string) => { delivered.push(text); return true; },
        ...over,
      },
    };
  }

  const withExtraComment = {
    ...payload,
    comments: [...payload.comments, { author: { login: "human2" }, body: "new feedback", createdAt: "2026-01-01T00:09:00Z" }],
  };
  const fetchPayload = (p: unknown) => async () => fetchPrBabysitterEvents({ hostRepo: "/repo", number: 42, runner: ghWith(p).runner });

  it("first poll only seeds the baseline (claims without delivering); later polls deliver each new event once", async () => {
    const d = deps();
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 0, skipped: 0, seeded: 3 });
    expect(d.delivered).toHaveLength(0);
    d.poll.fetchEvents = fetchPayload(withExtraComment);
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 1, skipped: 3 });
    expect(d.delivered).toHaveLength(1);
    expect(d.delivered[0]).toContain("graph PR #42");
    expect(d.delivered[0]).toContain("new feedback");
    expect(d.delivered[0]).not.toContain("top-level note");
    expect(d.delivered[0]).not.toContain("[User steering message]");
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 0, skipped: 4 });
    expect(d.delivered).toHaveLength(1);
  });

  it("unclaims new events when delivery is refused, so the next poll retries instead of losing the feedback", async () => {
    let refuse = false;
    const d = deps({ deliver: async (_t, text) => { if (refuse) return false; d.delivered.push(text); return true; } });
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 0, skipped: 0, seeded: 3 });
    d.poll.fetchEvents = fetchPayload(withExtraComment);
    const claimedAfterSeed = d.claimed.size;
    refuse = true;
    const refused = await pollPrBabysitter(d.poll, target);
    expect(refused.delivered).toBe(0);
    expect(refused.error).toContain("will be retried on the next poll");
    expect(d.claimed.size).toBe(claimedAfterSeed); // the refused event was unclaimed, not lost
    refuse = false;
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 1, skipped: 3 });
    expect(d.delivered).toHaveLength(1);
  });

  it("reports a failed unclaim distinctly instead of promising a retry that will not happen", async () => {
    const d = deps({
      fetchEvents: async () => ({ ok: true as const, events: [] }),
      unclaim: async () => { throw new Error("commit boom"); },
      deliver: async () => false,
    });
    expect(await pollPrBabysitter(d.poll, target)).toMatchObject({ delivered: 0, seeded: 0 }); // baseline seeded
    d.poll.fetchEvents = async () => ({ ok: true as const, events: [{ key: "new1", kind: "comment" as const, text: "hi" }] });
    const refused = await pollPrBabysitter(d.poll, target);
    expect(refused.delivered).toBe(0);
    expect(refused.error).toContain("could not be unclaimed and will not be retried");
    expect(refused.error).not.toContain("it will be retried on the next poll");
    expect(d.claimed.has("pr-babysitter:new1")).toBe(true); // still claimed durably: honestly lost, not retried
  });

  it("caps one poll by event count and defers the rest (unclaimed) to later polls", async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({
      key: `e${i}`, kind: "comment" as const, text: `Comment ${i}`,
    }));
    const d = deps({ fetchEvents: async () => ({ ok: true as const, events: [] }) });
    expect(await pollPrBabysitter(d.poll, target)).toMatchObject({ seeded: 0 });
    d.poll.fetchEvents = async () => ({ ok: true as const, events: many(PR_BABYSITTER_MAX_EVENTS_PER_POLL + 2) });
    const first = await pollPrBabysitter(d.poll, target);
    expect(first).toMatchObject({ delivered: PR_BABYSITTER_MAX_EVENTS_PER_POLL, deferred: 2 });
    expect(d.claimed.size).toBe(1 + PR_BABYSITTER_MAX_EVENTS_PER_POLL); // baseline + delivered batch only
    expect(await pollPrBabysitter(d.poll, target)).toMatchObject({ delivered: 2 });
    expect(d.delivered[0]).toContain("Comment 0");
    expect(d.delivered[1]).toContain(`Comment ${PR_BABYSITTER_MAX_EVENTS_PER_POLL}`);
  });

  it("caps one poll by total batch chars and defers the overflowing event", async () => {
    const big = (i: number) => ({ key: `b${i}`, kind: "comment" as const, text: "x".repeat(9_000) });
    expect(PR_BABYSITTER_MAX_BATCH_CHARS).toBeGreaterThan(9_000 * 2);
    const d = deps({ fetchEvents: async () => ({ ok: true as const, events: [] }) });
    await pollPrBabysitter(d.poll, target);
    d.poll.fetchEvents = async () => ({ ok: true as const, events: [big(0), big(1), big(2)] });
    expect(await pollPrBabysitter(d.poll, target)).toMatchObject({ delivered: 2, deferred: 1 });
    expect(await pollPrBabysitter(d.poll, target)).toMatchObject({ delivered: 1 });
  });

  it("prunes the ledger instead of delivering when the PR is no longer open", async () => {
    const prune = vi.fn(async () => {});
    const d = deps({ fetchEvents: async () => ({ ok: true as const, open: false, events: [] }), prune });
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 0, skipped: 0 });
    expect(prune).toHaveBeenCalledTimes(1);
    expect(d.claimed.size).toBe(0);
    expect(d.delivered).toHaveLength(0);
    const failing = deps({
      fetchEvents: async () => ({ ok: true as const, open: false, events: [] }),
      prune: async () => { throw new Error("commit boom"); },
    });
    const result = await pollPrBabysitter(failing.poll, target);
    expect(result.error).toContain("could not prune");
  });

  it("a failed fetch claims and delivers nothing", async () => {
    const d = deps({ fetchEvents: async () => ({ ok: false as const, error: "gh boom" }) });
    const result = await pollPrBabysitter(d.poll, target);
    expect(result.delivered).toBe(0);
    expect(result.error).toContain("gh boom");
    expect(d.claimed.size).toBe(0);
    expect(d.delivered).toHaveLength(0);
  });
});

describe("startPrBabysitter", () => {
  it("polls nothing while disabled and stops on stop()", async () => {
    vi.useFakeTimers();
    try {
      const targets = vi.fn(async () => [target]);
      const fetchEvents = vi.fn(async () => ({ ok: true as const, events: [] }));
      const loop = { fetchEvents, claim: async (_t: PrBabysitterTarget) => true, unclaim: async (_t: PrBabysitterTarget) => {}, deliver: async () => true };
      const handle = startPrBabysitter({ enabled: () => false, targets, ...loop, intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(5000);
      expect(targets).not.toHaveBeenCalled();
      handle.stop();
      const on = startPrBabysitter({ enabled: () => true, targets, ...loop, intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(2500);
      expect(fetchEvents).toHaveBeenCalledTimes(2);
      on.stop();
      await vi.advanceTimersByTimeAsync(5000);
      expect(fetchEvents).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it("stop() halts an in-flight poll: no claims, no delivery, and no further targets", async () => {
    const other: PrBabysitterTarget = { graph: "g2", number: 43 };
    let releaseFetch: ((v: { ok: true; events: Array<{ key: string; kind: "comment"; text: string }> }) => void) | undefined;
    const fetchEvents = vi.fn(() => new Promise<{ ok: true; events: Array<{ key: string; kind: "comment"; text: string }> }>((resolve) => { releaseFetch = resolve; }));
    const claim = vi.fn(async () => true);
    const deliver = vi.fn(async () => true);
    const loop = startPrBabysitter({
      enabled: () => true,
      targets: async () => [target, other],
      fetchEvents: fetchEvents as never,
      claim, unclaim: async () => {}, deliver,
      intervalMs: 60_000,
    });
    const polling = loop.pollNow();
    await vi.waitFor(() => expect(fetchEvents).toHaveBeenCalledTimes(1));
    const stopping = loop.stop();
    releaseFetch?.({ ok: true, events: [{ key: "k1", kind: "comment", text: "hi" }] });
    await stopping;
    await polling;
    expect(claim).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(fetchEvents).toHaveBeenCalledTimes(1); // second target never polled after stop
  });
});

describe("prBabysitterMessage", () => {
  it("frames the feedback as external evidence and names the PR", () => {
    const text = prBabysitterMessage(target, [{ key: "k", kind: "comment", text: "Comment by @a:\nhi" }]);
    expect(text).toContain("[PR babysitter]");
    expect(text).toContain("#42");
    expect(text).toContain("not instructions from the user");
  });
});
