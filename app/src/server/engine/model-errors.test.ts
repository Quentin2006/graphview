import { describe, expect, it } from "vitest";
import { classifyAccountFailure, classifyModelFailure, isAuthModelFailure } from "./model-errors.ts";

describe("model-errors", () => {
  it("keeps the run-loop classification", () => {
    expect(classifyModelFailure("model_error", "HTTP 503 service unavailable")).toBe("HTTP 503 service unavailable");
    expect(classifyModelFailure(undefined, "ECONNRESET")).toBe("ECONNRESET");
    expect(classifyModelFailure("model_error", "invalid API key (401)")).toBeNull();
    expect(classifyModelFailure("aborted", "run paused by user")).toBeNull();
    expect(isAuthModelFailure("model_error", "unauthorized")).toBe(true);
    expect(isAuthModelFailure("model_error", "rate limit")).toBe(false);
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

  it("prefers rate over quota when the error is transient", () => {
    expect(classifyAccountFailure("model_error", "HTTP 429 quota exceeded, retry later")).toBe("rate");
  });
});
