import { describe, expect, it } from "vitest";
import {
  MAX_PROVIDER_COOLDOWN_MS, MIN_RETRY_AFTER_MS, classifyAccountFailure, classifyModelFailure, classifyModelFailureKind,
  isAuthModelFailure, isQuotaModelFailure, parseRetryAfterMs,
} from "./model-errors.ts";

describe("model-errors", () => {
  it("classifies a settled model error once, for the run loop and the pool", () => {
    expect(classifyModelFailure("model_error", "HTTP 503 service unavailable")).toBe("HTTP 503 service unavailable");
    expect(classifyModelFailure(undefined, "ECONNRESET")).toBe("ECONNRESET");
    expect(classifyModelFailure("model_error", "invalid API key (401)")).toBeNull();
    expect(classifyModelFailure("aborted", "run paused by user")).toBeNull();
    expect(isAuthModelFailure("model_error", "unauthorized")).toBe(true);
    expect(isAuthModelFailure("model_error", "rate limit")).toBe(false);
  });

  it("parks a 429 that carries a Retry-After as quota, and leaves a bare 429 transient", () => {
    expect(classifyModelFailureKind("model_error", "HTTP 429 rate limit, retry-after: 30")).toEqual({
      kind: "quota", text: "HTTP 429 rate limit, retry-after: 30",
    });
    expect(classifyModelFailure("model_error", "HTTP 429 rate limit, retry-after: 30")).toBeNull();
    expect(isQuotaModelFailure("model_error", "HTTP 429 rate limit, retry-after: 30")).toBe(true);
    expect(classifyModelFailureKind("model_error", "HTTP 429 rate limit exceeded")).toEqual({
      kind: "transient", text: "HTTP 429 rate limit exceeded",
    });
  });

  it("parses Retry-After hints (seconds, units, HTTP-dates) with one floor and cap", () => {
    expect(parseRetryAfterMs("HTTP 429 (retry-after: 30)")).toBe(30_000);
    expect(parseRetryAfterMs("Retry-After: 1.5")).toBe(1_500);
    expect(parseRetryAfterMs("retry in 2 minutes")).toBeNull(); // only "retry after" is a header hint
    expect(parseRetryAfterMs("retry after 2m")).toBe(120_000);
    expect(parseRetryAfterMs("retry after 250 ms")).toBe(MIN_RETRY_AFTER_MS); // floored, never tight-loops
    const now = Date.parse("Wed, 21 Oct 2015 07:28:00 GMT");
    expect(parseRetryAfterMs(`Retry-After: ${new Date(now + 90_000).toUTCString()}`, now)).toBe(90_000);
    expect(parseRetryAfterMs("retry-after: 99999")).toBe(MAX_PROVIDER_COOLDOWN_MS);
    expect(parseRetryAfterMs("Retry-After: 0")).toBe(MIN_RETRY_AFTER_MS);
    expect(parseRetryAfterMs(`Retry-After: ${new Date(now - 90_000).toUTCString()}`, now)).toBe(MIN_RETRY_AFTER_MS);
    expect(parseRetryAfterMs("service unavailable")).toBeNull();
    expect(parseRetryAfterMs(undefined)).toBeNull();
  });

  it("classifies the account action a settled error calls for", () => {
    expect(classifyAccountFailure("model_error", "invalid API key (401)")).toBe("auth");
    expect(classifyAccountFailure("model_error", "HTTP 403 forbidden")).toBe("auth");
    expect(classifyAccountFailure("model_error", "insufficient quota")).toBe("quota");
    expect(classifyAccountFailure("model_error", "HTTP 402 payment required")).toBe("quota");
    expect(classifyAccountFailure("model_error", "HTTP 429 rate limit")).toBe("rate");
    expect(classifyAccountFailure("model_error", "HTTP 503 service unavailable")).toBe("rate");
    expect(classifyAccountFailure(undefined, "ECONNRESET")).toBe("rate");
  });

  it("takes no account action for context, aborted or unknown errors", () => {
    expect(classifyAccountFailure("model_error", "context window exceeded")).toBeNull();
    expect(classifyAccountFailure("model_error", "model not found")).toBeNull();
    expect(classifyAccountFailure("aborted", "run paused by user")).toBeNull();
    expect(classifyAccountFailure(undefined, undefined)).toBeNull();
  });

  it("cools a rate limit down even when it carries a Retry-After, and only excludes on real exhaustion", () => {
    expect(classifyAccountFailure("model_error", "HTTP 429 rate limit, retry-after: 30")).toBe("rate");
    expect(classifyAccountFailure("model_error", "HTTP 429 quota exceeded, retry later")).toBe("quota");
  });
});
