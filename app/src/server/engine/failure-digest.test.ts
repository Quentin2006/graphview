import { describe, expect, it } from "vitest";
import { buildFailureDigest, classifyFailure, FAILURE_DIGEST_MAX_CHARS } from "./failure-digest.ts";
import { raise } from "./raise.ts";
import { normalizeNodeRec } from "./run.ts";

describe("classifyFailure", () => {
  it("maps raise kinds first", () => {
    expect(classifyFailure({ why: "anything", reason: "contract" })).toBe("contract_violation");
    expect(classifyFailure({ why: "anything", reason: "max-attempts" })).toBe("timeout_limit");
    expect(classifyFailure({ why: "anything", reason: "conflict" })).toBe("merge_conflict");
    expect(classifyFailure({ why: "anything", reason: "check-failed" })).toBe("check_failed");
  });

  it("falls back to the failure text", () => {
    expect(classifyFailure({ why: "Check command failed (npm test, exit 1):\nboom" })).toBe("check_failed");
    expect(classifyFailure({ why: "Model error: request timed out" })).toBe("timeout_limit");
    expect(classifyFailure({ why: "Model error: 429 rate limit" })).toBe("provider_error");
    expect(classifyFailure({ why: "Model error: connection refused" })).toBe("provider_error");
    expect(classifyFailure({ why: "The node session ended without completing its contract (no valid submit_output)." })).toBe("contract_violation");
    expect(classifyFailure({ why: "CONFLICT (content): Merge conflict in src/a.ts" })).toBe("merge_conflict");
    expect(classifyFailure({ why: "the worker was killed (OOM)" })).toBe("crash");
    expect(classifyFailure({ why: "something odd" })).toBe("unknown");
  });
});

describe("buildFailureDigest", () => {
  const input = {
    failureClass: "check_failed" as const,
    why: "Check command failed (npm test, exit 1):\nexpected 1 to be 2",
    attempt: 2, maxAttempts: 3, checkFailures: 4, noProgressChecks: 1,
    files: ["src/a.ts", "src/b.ts", "src/a.ts"],
    recentErrors: ["Model error: socket hang up"],
  };

  it("is deterministic and lists class, files, check tail and errors", () => {
    const digest = buildFailureDigest(input);
    expect(buildFailureDigest(input)).toBe(digest);
    expect(digest).toContain("Previous attempt 2/3 failed: check_failed");
    expect(digest).toContain("check failures: 4 (1 with no file changes)");
    expect(digest).toContain("files touched (2): src/a.ts, src/b.ts");
    expect(digest).toContain("expected 1 to be 2");
    expect(digest).toContain("Model error: socket hang up");
  });

  it("keeps only the tail of a huge check output and stays bounded", () => {
    const digest = buildFailureDigest({ ...input, why: `HEADMARK\n${"x".repeat(20_000)}\nTAILMARK`, recentErrors: ["e".repeat(10_000)] });
    expect(digest).not.toContain("HEADMARK");
    expect(digest).toContain("TAILMARK");
    expect(digest.length).toBeLessThanOrEqual(FAILURE_DIGEST_MAX_CHARS);
  });

  it("redacts secrets with the export redaction", () => {
    const digest = buildFailureDigest({
      failureClass: "provider_error", why: "request failed: Authorization: Bearer abc123token",
      files: ["src/sk-live-secret-123.ts"],
      recentErrors: ["used sk-live-secret-123 here"],
    });
    expect(digest).toContain("Bearer [redacted]");
    expect(digest).toContain("used [redacted] here");
    expect(digest).toContain("src/[redacted].ts");
    expect(digest).not.toContain("abc123token");
    expect(digest).not.toContain("sk-live-secret-123");
  });

  it("caps each file path so long paths cannot eat the digest", () => {
    const digest = buildFailureDigest({ failureClass: "check_failed", files: [`${"a".repeat(300)}/file.ts`] });
    expect(digest).not.toContain("a".repeat(200));
    expect(digest).toContain("/file.ts");
    expect(digest.length).toBeLessThanOrEqual(FAILURE_DIGEST_MAX_CHARS);
  });
});

describe("raise failure triage", () => {
  const fakeRun = (node: Record<string, unknown>) => ({ nodes: { a: node }, inbox: [] }) as never;

  it("replaces a stale check_failed class/digest on a later contract failure", () => {
    const node: Record<string, unknown> = {
      status: "running", failure: null, conversationId: 1, seq: 0, attempt: 2, maxAttempts: 3,
      checkFailures: 3, noProgressChecks: 0, lastModelError: null,
      failureClass: "check_failed",
      failureDigest: "Previous attempt 1/3 failed: check_failed\nfiles touched (1): src/old.ts",
    };
    raise(fakeRun(node), "a", "contract", "Output file src/missing.ts does not exist");
    expect(node.failureClass).toBe("contract_violation");
    expect(node.failureDigest).toContain("contract_violation");
    expect(node.failureDigest).toContain("does not exist");
    expect(node.failureDigest).not.toContain("src/old.ts");

    // Class absent but a mismatched digest present: the digest is rebuilt, not kept.
    const noClass: Record<string, unknown> = { ...node, failureClass: null, failureDigest: "STALE DIGEST" };
    raise(fakeRun(noClass), "a", "contract", "Output file src/missing.ts does not exist");
    expect(noClass.failureClass).toBe("contract_violation");
    expect(noClass.failureDigest).not.toContain("STALE DIGEST");
  });

  it("keeps the just-built check_failed digest (files included) on a check-failed raise", () => {
    const prebuilt = "Previous attempt 2/3 failed: check_failed\nfiles touched (1): src/a.ts";
    const node: Record<string, unknown> = {
      status: "running", failure: null, conversationId: 1, seq: 0, attempt: 2, maxAttempts: 3,
      checkFailures: 3, noProgressChecks: 0, lastModelError: null,
      failureClass: "check_failed", failureDigest: prebuilt,
    };
    raise(fakeRun(node), "a", "check-failed", "Check command failed (npm test, exit 1):\nboom");
    expect(node.failureClass).toBe("check_failed");
    expect(node.failureDigest).toBe(prebuilt);
  });
});

describe("normalizeNodeRec failure triage validation", () => {
  it("keeps a valid class/digest and defaults missing ones to null (old docs)", () => {
    const rec = normalizeNodeRec({ failureClass: "check_failed", failureDigest: "digest" }, "n");
    expect(rec.failureClass).toBe("check_failed");
    expect(rec.failureDigest).toBe("digest");
    expect(normalizeNodeRec({}, "n").failureClass).toBeNull();
    expect(normalizeNodeRec({}, "n").failureDigest).toBeNull();
  });

  it("drops an invalid class and a non-string digest, and caps an oversized digest", () => {
    expect(normalizeNodeRec({ failureClass: "bogus" } as never, "n").failureClass).toBeNull();
    expect(normalizeNodeRec({ failureClass: 42 } as never, "n").failureClass).toBeNull();
    expect(normalizeNodeRec({ failureDigest: 123 } as never, "n").failureDigest).toBeNull();
    expect(normalizeNodeRec({ failureDigest: { text: "x" } } as never, "n").failureDigest).toBeNull();
    const capped = normalizeNodeRec({ failureDigest: "x".repeat(5_000) }, "n").failureDigest;
    expect(capped).toHaveLength(FAILURE_DIGEST_MAX_CHARS);
  });
});
