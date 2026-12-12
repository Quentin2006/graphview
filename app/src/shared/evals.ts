// Shared (browser + server) types and pure helpers for evals: a benchmark suite of frozen
// graphs or goals, run once per variant. Storage/execution live in server/evals.ts; this file
// only validates the suite envelope and scores attempts, so both sides agree on the rules.
import type { Graph } from "./types.ts";
import type { GraphStatus, NodeUsage } from "./runstate.ts";
import { SKILL_MAX_DESCRIPTION, SKILL_NAME_RE } from "./skills.ts";
import { effectiveIsolation, nodeKind, pathProblem, validateGraph } from "./validate.ts";

export const EVAL_MAX_CASES = 50;
export const EVAL_MAX_VARIANTS = 4;
export const EVAL_MAX_CHECKS = 20;
export const EVAL_MAX_TITLE = 120;
export const EVAL_MAX_PROMPT_SUFFIX = 2_000;
/** Case, variant and check ids: simple identifiers usable in an instance folder name. */
export const EVAL_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Every terminal-ish run status a `status` check may expect. */
export const GRAPH_STATUSES: readonly GraphStatus[] = ["draft", "running", "paused", "done", "attention", "finished"];

export type EvalCheck =
  | { id: string; kind: "status"; expect?: GraphStatus }        // default: terminal done/finished
  | { id: string; kind: "output"; files: string[] }             // each glob matches >=1 file
  | { id: string; kind: "contains"; path: string; text: string }// literal substring
  | { id: string; kind: "command"; command: string }            // container-only
  | { id: string; kind: "budget"; maxTokens: number };          // graph usage.totalTokens <= max

/** One attempt's input: exactly one of a frozen graph or a goal (the Architect builds the graph). */
export interface EvalCase {
  id: string;
  title: string;
  goal?: string;
  graph?: Graph;
  timeoutSec?: number;
  checks: EvalCheck[];
}

/** A throwaway patch applied to every attempt of a run (no per-node maps). */
export interface EvalVariant {
  id: string;
  label: string;
  model?: string;
  architectModel?: string;
  promptSuffix?: string;
}

export interface EvalSuite {
  kind: "eval-suite";
  name: string;
  title: string;
  description: string;
  version: 1;
  /** 0..1, default 1.0. */
  threshold?: number;
  cases: EvalCase[];
  variants?: EvalVariant[];
}

export type EvalVerdict = "pass" | "fail" | "inconclusive" | "interrupted" | "cancelled";

/** One check's outcome: ok true/false, or null when it could not be evaluated (infra error). */
export interface EvalCheckResult {
  id: string;
  ok: boolean | null;
  detail: string;
}

export interface EvalAttemptResult {
  runId: string;
  suite: string;
  suiteHash: string;
  caseId: string;
  variantId: string;
  repeat: number;
  graphName: string;
  verdict: EvalVerdict;
  score: number;
  checks: EvalCheckResult[];
  usage?: NodeUsage;
  durationMs: number;
  models: { architect?: string; defaultNode?: string };
  startedAt: string;
  finishedAt: string;
}

export interface EvalSummary {
  passed: number;
  total: number;
  score: number;
  threshold: number;
  complete: boolean;
}

export interface EvalRunRecord {
  id: string;
  suite: string;
  suiteHash: string;
  variantIds: string[];
  status: "running" | "done" | "cancelled" | "interrupted";
  startedAt: string;
  finishedAt?: string;
  summary?: EvalSummary;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function unknownFields(o: Record<string, unknown>, allowed: readonly string[], at: string, errors: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`${at}: unknown field "${k}"`);
}

function optionalString(v: unknown, at: string, errors: string[], max = EVAL_MAX_TITLE): void {
  if (v === undefined) return;
  if (typeof v !== "string" || v.trim() === "") errors.push(`${at} must be a non-empty string`);
  else if (v.length > max) errors.push(`${at} must be at most ${max} characters`);
}

function checkCheck(raw: unknown, at: string, errors: string[]): void {
  if (!isObj(raw)) return void errors.push(`${at} must be an object`);
  if (typeof raw.id !== "string" || !EVAL_ID_RE.test(raw.id))
    errors.push(`${at}.id must match ${EVAL_ID_RE}`);
  switch (raw.kind) {
    case "status":
      unknownFields(raw, ["id", "kind", "expect"], at, errors);
      if (raw.expect !== undefined && !GRAPH_STATUSES.includes(raw.expect as GraphStatus))
        errors.push(`${at}.expect must be one of ${GRAPH_STATUSES.join(", ")}`);
      break;
    case "output":
      unknownFields(raw, ["id", "kind", "files"], at, errors);
      if (!Array.isArray(raw.files) || raw.files.length === 0) errors.push(`${at}.files must be a non-empty array`);
      else
        for (const f of raw.files) {
          if (typeof f !== "string") errors.push(`${at}.files must be strings`);
          else {
            const p = pathProblem(f, "output");
            if (p) errors.push(`${at}.files "${f}" ${p}`);
          }
        }
      break;
    case "contains": {
      unknownFields(raw, ["id", "kind", "path", "text"], at, errors);
      if (typeof raw.path !== "string") errors.push(`${at}.path must be a string`);
      else {
        const p = pathProblem(raw.path);
        if (p) errors.push(`${at}.path "${raw.path}" ${p}`);
      }
      if (typeof raw.text !== "string" || raw.text === "") errors.push(`${at}.text must be a non-empty string`);
      break;
    }
    case "command":
      unknownFields(raw, ["id", "kind", "command"], at, errors);
      if (typeof raw.command !== "string" || raw.command.trim() === "") errors.push(`${at}.command must be a non-empty string`);
      break;
    case "budget":
      unknownFields(raw, ["id", "kind", "maxTokens"], at, errors);
      if (typeof raw.maxTokens !== "number" || !Number.isInteger(raw.maxTokens) || raw.maxTokens < 1)
        errors.push(`${at}.maxTokens must be a positive integer`);
      break;
    default:
      errors.push(`${at}.kind must be one of "status", "output", "contains", "command", "budget"`);
  }
}

/**
 * Why a graph cannot run inside an eval: one entry per host-resolved node. Mirrors the engine: explicit
 * host isolation, plus condition and milestone nodes, which the engine always runs on the host.
 * Goal cases build their graph at run time, so they must re-run this check on the built graph.
 */
export function evalGraphIsolationErrors(graph: Graph): string[] {
  const errors: string[] = [];
  for (const n of graph.nodes) {
    const kind = nodeKind(n);
    if (kind === "condition" || kind === "milestone" || effectiveIsolation(n) === "host")
      errors.push(`node "${n.id}" uses host isolation; eval cases must run in containers`);
  }
  return errors;
}

function checkCase(raw: unknown, at: string, errors: string[], seenIds: Set<string>): void {
  if (!isObj(raw)) return void errors.push(`${at} must be an object`);
  unknownFields(raw, ["id", "title", "goal", "graph", "timeoutSec", "checks"], at, errors);
  if (typeof raw.id !== "string" || !EVAL_ID_RE.test(raw.id)) errors.push(`${at}.id must match ${EVAL_ID_RE}`);
  else if (seenIds.has(raw.id)) errors.push(`${at}.id "${raw.id}" is duplicated`);
  else seenIds.add(raw.id);
  if (typeof raw.title !== "string" || raw.title.trim() === "") errors.push(`${at}.title must be a non-empty string`);
  else if (raw.title.length > EVAL_MAX_TITLE) errors.push(`${at}.title must be at most ${EVAL_MAX_TITLE} characters`);

  const hasGoal = raw.goal !== undefined;
  const hasGraph = raw.graph !== undefined;
  if (hasGoal === hasGraph) errors.push(`${at}: exactly one of goal or graph is required`);
  if (hasGoal) {
    if (typeof raw.goal !== "string" || raw.goal.trim() === "") errors.push(`${at}.goal must be a non-empty string`);
  }
  if (hasGraph) {
    const result = validateGraph(raw.graph);
    if (!result.ok) for (const e of result.errors) errors.push(`${at}.graph: ${e}`);
    else for (const e of evalGraphIsolationErrors(result.graph)) errors.push(`${at}.graph: ${e}`);
  }
  if (raw.timeoutSec !== undefined) {
    const t = raw.timeoutSec;
    if (typeof t !== "number" || !Number.isInteger(t) || t < 1) errors.push(`${at}.timeoutSec must be a positive integer`);
  }
  if (!Array.isArray(raw.checks) || raw.checks.length === 0) errors.push(`${at}.checks must be a non-empty array`);
  else {
    if (raw.checks.length > EVAL_MAX_CHECKS) errors.push(`${at}.checks must have at most ${EVAL_MAX_CHECKS} entries`);
    const checkIds = new Set<string>();
    raw.checks.forEach((c, i) => {
      checkCheck(c, `${at}.checks[${i}]`, errors);
      if (isObj(c) && typeof c.id === "string") {
        if (checkIds.has(c.id)) errors.push(`${at}.checks[${i}].id "${c.id}" is duplicated`);
        else checkIds.add(c.id);
      }
    });
  }
}

function checkVariant(raw: unknown, at: string, errors: string[], seenIds: Set<string>): void {
  if (!isObj(raw)) return void errors.push(`${at} must be an object`);
  unknownFields(raw, ["id", "label", "model", "architectModel", "promptSuffix"], at, errors);
  if (typeof raw.id !== "string" || !EVAL_ID_RE.test(raw.id)) errors.push(`${at}.id must match ${EVAL_ID_RE}`);
  else if (seenIds.has(raw.id)) errors.push(`${at}.id "${raw.id}" is duplicated`);
  else seenIds.add(raw.id);
  if (typeof raw.label !== "string" || raw.label.trim() === "") errors.push(`${at}.label must be a non-empty string`);
  else if (raw.label.length > EVAL_MAX_TITLE) errors.push(`${at}.label must be at most ${EVAL_MAX_TITLE} characters`);
  optionalString(raw.model, `${at}.model`, errors);
  optionalString(raw.architectModel, `${at}.architectModel`, errors);
  optionalString(raw.promptSuffix, `${at}.promptSuffix`, errors, EVAL_MAX_PROMPT_SUFFIX);
}

/**
 * Validate an eval suite envelope. Returns human-readable errors; empty means valid.
 * Strict: unknown fields are rejected at every level, embedded graphs go through
 * validateGraph, and host-isolation nodes are refused so no eval path reaches host execution.
 */
export function checkEvalSuite(raw: unknown): string[] {
  if (!isObj(raw)) return ["eval suite must be an object"];
  const errors: string[] = [];
  unknownFields(raw, ["kind", "name", "title", "description", "version", "threshold", "cases", "variants"], "suite", errors);

  if (raw.kind !== "eval-suite") errors.push('kind must be "eval-suite"');
  if (typeof raw.name !== "string" || !SKILL_NAME_RE.test(raw.name)) errors.push(`name must match ${SKILL_NAME_RE}`);
  if (typeof raw.title !== "string" || raw.title.trim() === "") errors.push("title must be a non-empty string");
  else if (raw.title.length > EVAL_MAX_TITLE) errors.push(`title must be at most ${EVAL_MAX_TITLE} characters`);
  if (typeof raw.description !== "string" || raw.description.trim() === "") errors.push("description must be a non-empty string");
  else {
    if (raw.description.includes("\n") || raw.description.includes("\r")) errors.push("description must be a single line");
    if (raw.description.length > SKILL_MAX_DESCRIPTION) errors.push(`description must be at most ${SKILL_MAX_DESCRIPTION} characters`);
  }
  if (raw.version !== 1) errors.push("version must be 1");
  if (raw.threshold !== undefined) {
    const t = raw.threshold;
    if (typeof t !== "number" || !Number.isFinite(t) || t < 0 || t > 1) errors.push("threshold must be a number between 0 and 1");
  }

  if (!Array.isArray(raw.cases) || raw.cases.length === 0) errors.push("cases must be a non-empty array");
  else {
    if (raw.cases.length > EVAL_MAX_CASES) errors.push(`cases must have at most ${EVAL_MAX_CASES} entries`);
    const caseIds = new Set<string>();
    raw.cases.forEach((c, i) => checkCase(c, `cases[${i}]`, errors, caseIds));
  }

  if (raw.variants !== undefined) {
    if (!Array.isArray(raw.variants) || raw.variants.length === 0) errors.push("variants must be a non-empty array when present");
    else {
      if (raw.variants.length > EVAL_MAX_VARIANTS) errors.push(`variants must have at most ${EVAL_MAX_VARIANTS} entries`);
      const variantIds = new Set<string>();
      raw.variants.forEach((v, i) => checkVariant(v, `variants[${i}]`, errors, variantIds));
    }
  }
  return errors;
}

// ---- scoring -------------------------------------------------------------

/** An attempt counts toward the mean only when its checks actually decided it. */
export const isScoredVerdict = (v: EvalVerdict): boolean => v === "pass" || v === "fail";

/** Case score: passed checks over total checks. A check that could not run (ok null) counts as not passed. */
export function evalCaseScore(checks: readonly EvalCheckResult[]): number {
  return checks.length ? checks.filter((c) => c.ok === true).length / checks.length : 0;
}

/**
 * The verdict of one attempt. Cancel/interrupt outrank the checks; a check that errored
 * (ok null) makes the attempt inconclusive; otherwise all checks passing is a pass.
 */
export function evalAttemptVerdict(
  checks: readonly EvalCheckResult[],
  opts: { interrupted?: boolean; cancelled?: boolean } = {},
): EvalVerdict {
  if (opts.cancelled) return "cancelled";
  if (opts.interrupted) return "interrupted";
  if (!checks.length || checks.some((c) => c.ok === null)) return "inconclusive";
  return checks.every((c) => c.ok === true) ? "pass" : "fail";
}

/**
 * Summary of a run against its declared denominator (`total` = planned attempts).
 * `score` is the mean over scored attempts only (inconclusive/interrupted/cancelled are
 * excluded), and `complete` is false while any attempt is missing or was interrupted/cancelled,
 * so an incomplete run cannot pass silently.
 */
export function evalSummary(attempts: readonly EvalAttemptResult[], total: number, threshold: number): EvalSummary {
  const scored = attempts.filter((a) => isScoredVerdict(a.verdict));
  const score = scored.length ? scored.reduce((s, a) => s + a.score, 0) / scored.length : 0;
  return {
    passed: attempts.filter((a) => a.verdict === "pass").length,
    total,
    score,
    threshold,
    complete: attempts.length === total && !attempts.some((a) => a.verdict === "interrupted" || a.verdict === "cancelled"),
  };
}

/** Whether the run counts as a success: every attempt accounted for and the mean at or above the threshold. */
export function evalThresholdMet(s: EvalSummary): boolean {
  return s.total > 0 && s.complete && s.score >= s.threshold;
}
