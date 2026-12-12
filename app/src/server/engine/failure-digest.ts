// Deterministic, bounded digest of a failed node attempt, injected into the next attempt's prompt and
// into the Architect's raise turn. No model call: it only formats what the run already recorded.
import type { FailureClass } from "../../shared/runstate.ts";
import { redactSecrets } from "../export.ts";

/** Whole-digest cap; the check tail below is capped first, so this only trims pathological input. */
export const FAILURE_DIGEST_MAX_CHARS = 2_000;
const CHECK_TAIL_MAX_CHARS = 1_200;
const ERROR_MAX_CHARS = 240;
const FILE_MAX_CHARS = 120;
const MAX_FILES = 12;
const MAX_ERRORS = 3;

const redact = (text: string): string => String(redactSecrets(text));

/** Last `max` chars of a text, on a line boundary when one is close, with an explicit lead marker. */
export function tailCap(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(text.length - max);
  const nl = cut.indexOf("\n");
  return `… [truncated]\n${nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut}`;
}

const MERGE_CONFLICT = /merge conflict|CONFLICT \(|conflicted|automatic merge failed/i;
const CONTRACT = /contract|no valid (?:submit_output|submit_route)|missing or invalid output|does not exist|did not match any file|output (?:file|glob)/i;
const TIMEOUT_LIMIT = /timed?[ -]?out|\btimeout\b|reached the limit|max[- ]?attempts?|loop budget|token budget|step budget/i;
const CHECK_FAILED = /check command failed|output check failed|check failed|no progress/i;
const PROVIDER_ERROR = /model error|provider|rate.?limit|quota|unauthori[sz]ed|insufficient|overloaded|service unavailable|bad gateway/i;
const CRASH = /crash|segfault|killed|out of memory|\bOOM\b|process exited|exit code/i;

/**
 * Classify a failure into the fixed failure enum. `reason` is a raise kind ("contract", "max-attempts",
 * "conflict"...) when one is known; otherwise the failure text decides. Deterministic and text-only.
 */
export function classifyFailure(input: { why?: string | null; lastModelError?: string | null; reason?: string | null }): FailureClass {
  switch (input.reason) {
    case "conflict": case "merge-denied": return "merge_conflict";
    case "contract": return "contract_violation";
    case "max-attempts": case "loop-exhausted": return "timeout_limit";
    case "check-failed": case "changes-requested": return "check_failed";
    case "base-moved": return "merge_conflict";
    default: break;
  }
  const text = `${input.why ?? ""}\n${input.lastModelError ?? ""}`;
  if (MERGE_CONFLICT.test(text)) return "merge_conflict";
  if (CONTRACT.test(text)) return "contract_violation";
  if (TIMEOUT_LIMIT.test(text)) return "timeout_limit";
  if (CHECK_FAILED.test(text)) return "check_failed";
  if (PROVIDER_ERROR.test(text)) return "provider_error";
  if (CRASH.test(text)) return "crash";
  return "unknown";
}

export interface FailureDigestInput {
  failureClass: FailureClass;
  why?: string | null;
  attempt?: number;
  maxAttempts?: number;
  checkFailures?: number;
  noProgressChecks?: number;
  /** Files the attempt changed, already relative to the workspace. */
  files?: readonly string[];
  /** Recent tool/model error lines, newest last. */
  recentErrors?: readonly (string | null | undefined)[];
}

/**
 * Compact "previous attempt" digest: class, last failing check output tail, files touched, recent
 * errors. Every free-text part is redacted with the export redaction and capped; the result is stable
 * for the same input (no timestamps, no ordering from a set).
 */
export function buildFailureDigest(input: FailureDigestInput): string {
  const lines = [`Previous attempt${input.attempt ? ` ${input.attempt}${input.maxAttempts ? `/${input.maxAttempts}` : ""}` : ""} failed: ${input.failureClass}`];
  if (input.checkFailures) lines.push(`check failures: ${input.checkFailures}${input.noProgressChecks ? ` (${input.noProgressChecks} with no file changes)` : ""}`);
  const files = [...new Set((input.files ?? []).map((f) => tailCap(redact(f.trim()), FILE_MAX_CHARS)).filter(Boolean))].slice(0, MAX_FILES);
  if (files.length) lines.push(`files touched (${files.length}): ${files.join(", ")}`);
  const why = tailCap(redact(input.why ?? ""), CHECK_TAIL_MAX_CHARS).trim();
  if (why) lines.push("last failing output (tail):", why);
  const errors = (input.recentErrors ?? []).filter((e): e is string => typeof e === "string" && e.trim() !== "")
    .slice(-MAX_ERRORS).map((e) => `- ${tailCap(redact(e.trim()), ERROR_MAX_CHARS)}`);
  if (errors.length) lines.push("recent errors:", ...errors);
  const digest = lines.join("\n");
  if (digest.length <= FAILURE_DIGEST_MAX_CHARS) return digest;
  const marker = "\n… [digest truncated]";
  return `${digest.slice(0, FAILURE_DIGEST_MAX_CHARS - marker.length)}${marker}`;
}
