import { describe, expect, it } from "vitest";
import type { LiveNode } from "../shared/runstate.ts";
import { FRESH_RETRY_TITLE, lastModelErrorLine, providerCooldownLines, resumeCountdown, resumeNotice, resumeSecondsLeft, retryLabels } from "./resume.ts";

const live = (extra: Partial<LiveNode> = {}): LiveNode => ({ status: "running", conversationId: 1, ...extra });

describe("resume formatting", () => {
  it("counts whole seconds up to a due time, never below zero", () => {
    expect(resumeSecondsLeft("2026-01-01T00:00:10.000Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(10);
    expect(resumeSecondsLeft("2026-01-01T00:00:00.500Z", Date.parse("2026-01-01T00:00:00.000Z"))).toBe(1);
    expect(resumeSecondsLeft("2026-01-01T00:00:00.000Z", Date.parse("2026-01-01T00:00:05.000Z"))).toBe(0);
    expect(resumeSecondsLeft("not-a-date", 0)).toBe(0);
  });

  it("formats the countdown, with Resuming now… at zero", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(resumeCountdown("2026-01-01T00:00:09.000Z", now)).toBe("Resuming the same conversation in 9s");
    expect(resumeCountdown("2026-01-01T00:00:00.000Z", now)).toBe("Resuming now…");
  });

  it("builds the reconnect notice only while a resume is pending", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(resumeNotice(live(), now)).toBeNull();
    expect(resumeNotice(live({
      resumeAt: "2026-01-01T00:00:12.000Z", lastModelError: "ECONNRESET", resumes: 2, maxResumes: 5,
    }), now)).toBe("Model call failed: ECONNRESET. Resuming the same conversation in 12s (try 2/5).");
    expect(resumeNotice(live({
      resumeAt: "2026-01-01T00:00:00.000Z", lastModelError: "timeout", resumes: 5, maxResumes: 5,
    }), now)).toBe("Model call failed: timeout. Resuming now… (try 5/5).");
    expect(resumeNotice(live({ resumeAt: "2026-01-01T00:00:12.000Z" }), now))
      .toBe("Model call failed: . Resuming the same conversation in 12s (try 0/0).");
  });

  it("shows cooldown state instead of the resume counter for quota-parked nodes", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    const text = resumeNotice(live({
      quotaParked: true, model: "p/model-x", resumeAt: "2026-01-01T00:00:42.000Z",
      lastModelError: "insufficient_quota", quotaResumes: 2, resumes: 0, maxResumes: 5,
    }), now);
    expect(text).toBe("Quota/rate limit: insufficient_quota. p/model-x cooling down. Resuming in 42s (parked 2×, no attempt spent).");
    expect(text).not.toContain("(try ");
    // A waiting node blocked by its provider cooldown (no resume of its own) says so too.
    expect(resumeNotice(live({ status: "waiting", model: "p/model-x" }), now, { "p/model-x": "2026-01-01T00:00:09.000Z" }))
      .toBe("p/model-x cooling down — this node can start in 9s.");
    // Transient notices keep the counter.
    expect(resumeNotice(live({
      resumeAt: "2026-01-01T00:00:12.000Z", lastModelError: "ECONNRESET", resumes: 2, maxResumes: 5,
    }), now)).toContain("(try 2/5)");
  });

  it("lists active provider cooldowns with remaining time, soonest first", () => {
    const now = Date.parse("2026-01-01T00:00:00.000Z");
    expect(providerCooldownLines(undefined, now)).toEqual([]);
    expect(providerCooldownLines({}, now)).toEqual([]);
    expect(providerCooldownLines({
      "p/slow": "2026-01-01T00:01:00.000Z", "q/fast": "2026-01-01T00:00:05.000Z", "r/gone": "2025-12-31T23:59:00.000Z",
    }, now)).toEqual(["q/fast cooling down — 5s left", "p/slow cooling down — 60s left"]);
  });

  it("labels retry buttons by resumability", () => {
    expect(retryLabels(true)).toEqual({ primary: "Resume node", secondary: "Start fresh" });
    expect(retryLabels(false)).toEqual({ primary: "Retry node", secondary: null });
    expect(retryLabels(undefined)).toEqual({ primary: "Retry node", secondary: null });
    expect(FRESH_RETRY_TITLE).toContain("files on disk are kept");
  });

  it("formats the last model error line", () => {
    expect(lastModelErrorLine(undefined)).toBeNull();
    expect(lastModelErrorLine("")).toBeNull();
    expect(lastModelErrorLine("429 rate limit")).toBe("Last model error: 429 rate limit");
  });
});
