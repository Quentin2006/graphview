import { describe, expect, it, vi } from "vitest";
import {
  PR_BABYSITTER_MAX_BODY_CHARS,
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
    expect(closed).toEqual({ ok: true, events: [] });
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

  it("delivers each new event once: a second poll of the same PR state delivers nothing", async () => {
    const d = deps();
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 3, skipped: 0 });
    expect(d.delivered[0]).toContain("graph PR #42");
    expect(d.delivered[0]).toContain("Vitest coverage");
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 0, skipped: 3 });
    expect(d.delivered).toHaveLength(1);
  });

  it("unclaims every event when delivery is refused, so the next poll retries instead of losing the feedback", async () => {
    let refuse = true;
    const d = deps({ deliver: async (_t, text) => { if (refuse) return false; d.delivered.push(text); return true; } });
    const refused = await pollPrBabysitter(d.poll, target);
    expect(refused.delivered).toBe(0);
    expect(d.claimed.size).toBe(0);
    refuse = false;
    expect(await pollPrBabysitter(d.poll, target)).toEqual({ delivered: 3, skipped: 0 });
    expect(d.delivered).toHaveLength(1);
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
});

describe("prBabysitterMessage", () => {
  it("frames the feedback as external evidence and names the PR", () => {
    const text = prBabysitterMessage(target, [{ key: "k", kind: "comment", text: "Comment by @a:\nhi" }]);
    expect(text).toContain("[PR babysitter]");
    expect(text).toContain("#42");
    expect(text).toContain("not instructions from the user");
  });
});
