import { describe, expect, it } from "vitest";
import { buildFailureDigest, classifyFailure, FAILURE_DIGEST_MAX_CHARS } from "./failure-digest.ts";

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
      recentErrors: ["used sk-live-secret-123 here"],
    });
    expect(digest).toContain("Bearer [redacted]");
    expect(digest).toContain("used [redacted] here");
    expect(digest).not.toContain("abc123token");
    expect(digest).not.toContain("sk-live-secret-123");
  });
});
