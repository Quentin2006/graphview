// Shared (browser + server) types and pure helpers for automations: a named schedule that
// starts a graph run (existing graph, or a fresh instance of a library template) in a project.
// Storage and firing live in server/automations.ts; this file only validates and computes times.
import { SKILL_NAME_RE } from "./skills.ts";

export const AUTOMATION_MIN_INTERVAL_MINUTES = 15;
export const AUTOMATION_MAX_INTERVAL_MINUTES = 43_200; // 30 days
export const AUTOMATION_MAX_NAME_LENGTH = 80;
export const AUTOMATION_MAX_GOAL_LENGTH = 2_000;

/** Existing graph names (the graph.json folder id rule) and template names (library names). */
export const AUTOMATION_GRAPH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const AUTOMATION_DAILY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export type AutomationTarget = { kind: "template"; name: string } | { kind: "graph"; name: string };

export type AutomationSchedule =
  | { type: "interval"; everyMinutes: number }
  | { type: "daily"; time: string; weekdays?: number[] };

export type AutomationOutcomeKind = "started" | "skipped-running" | "skipped-cap" | "error";
export type AutomationTrigger = "schedule" | "manual" | "overdue";

export interface AutomationOutcome {
  kind: AutomationOutcomeKind;
  /** ISO time of the fire. */
  at: string;
  trigger: AutomationTrigger;
  /** Graph the fire acted on: the target graph, or the new template instance. */
  graphName?: string;
  message?: string;
}

export interface AutomationRecord {
  id: string;
  name: string;
  projectId: string;
  enabled: boolean;
  target: AutomationTarget;
  schedule: AutomationSchedule;
  /** Overrides the template graph's goal (template targets); a graph target keeps its own goal. */
  goal?: string;
  /** ISO time of the next scheduled fire. */
  nextRunAt: string;
  lastRunAt: string | null;
  lastOutcome?: AutomationOutcome;
  /** Fires counted today (server-local date); resets when the date rolls over. */
  runsToday: { date: string; count: number };
  /** Dedupe key of the last fire (`schedule:<prevNextRunAt>` or `manual:<at>`), persisted with the outcome. */
  lastTriggerKey?: string;
}

/** Body of POST /automations (next slice). `enabled` defaults to true. */
export interface AutomationCreateInput {
  name: string;
  projectId: string;
  enabled?: boolean;
  target: AutomationTarget;
  schedule: AutomationSchedule;
  goal?: string;
}

/** Body of PUT /automations/:id: every field optional; `goal: null` clears the override. */
export type AutomationPatch = Partial<Omit<AutomationCreateInput, "goal">> & { goal?: string | null };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Validate the user-supplied fields of an automation (create body or merged update).
 * Returns human-readable errors; empty means valid. Existence of the project/graph/template
 * is the server's check, not this one's.
 */
export function checkAutomation(input: unknown): string[] {
  if (!isObj(input)) return ["automation must be an object"];
  const errors: string[] = [];

  if (typeof input.name !== "string" || input.name.trim() === "") errors.push("name must be a non-empty string");
  else if (input.name.trim().length > AUTOMATION_MAX_NAME_LENGTH) errors.push(`name must be at most ${AUTOMATION_MAX_NAME_LENGTH} characters`);

  if (typeof input.projectId !== "string" || input.projectId.trim() === "") errors.push("projectId must be a non-empty string");

  if (input.enabled !== undefined && typeof input.enabled !== "boolean") errors.push("enabled must be true or false");

  const target = input.target;
  if (!isObj(target)) errors.push("target must be an object");
  else if (target.kind !== "template" && target.kind !== "graph") errors.push('target.kind must be "template" or "graph"');
  else if (typeof target.name !== "string" || target.name.trim() === "")
    errors.push("target.name must be a non-empty string");
  else if (target.kind === "graph" && !AUTOMATION_GRAPH_NAME_RE.test(target.name))
    errors.push("target.name must be a simple graph identifier (letters, digits, - _)");
  else if (target.kind === "template" && !SKILL_NAME_RE.test(target.name))
    errors.push("target.name must be a library template name (lowercase letters, digits and hyphens)");

  if (input.goal !== undefined && input.goal !== null) {
    if (typeof input.goal !== "string") errors.push("goal must be a string");
    else if (input.goal.length > AUTOMATION_MAX_GOAL_LENGTH) errors.push(`goal must be at most ${AUTOMATION_MAX_GOAL_LENGTH} characters`);
  }

  const schedule = input.schedule;
  if (!isObj(schedule)) errors.push("schedule must be an object");
  else if (schedule.type === "interval") {
    const m = schedule.everyMinutes;
    if (typeof m !== "number" || !Number.isInteger(m) || m < AUTOMATION_MIN_INTERVAL_MINUTES || m > AUTOMATION_MAX_INTERVAL_MINUTES)
      errors.push(`schedule.everyMinutes must be an integer between ${AUTOMATION_MIN_INTERVAL_MINUTES} and ${AUTOMATION_MAX_INTERVAL_MINUTES}`);
  } else if (schedule.type === "daily") {
    if (typeof schedule.time !== "string" || !AUTOMATION_DAILY_TIME_RE.test(schedule.time))
      errors.push('schedule.time must be "HH:MM" (00-23 hours, 00-59 minutes)');
    if (schedule.weekdays !== undefined) {
      const w = schedule.weekdays;
      if (!Array.isArray(w) || !w.length || w.some((n) => !Number.isInteger(n) || (n as number) < 0 || (n as number) > 6))
        errors.push("schedule.weekdays must be a non-empty array of integers between 0 and 6 (0 = Sunday)");
      else if (new Set(w).size !== w.length) errors.push("schedule.weekdays must not contain duplicates");
    }
  } else errors.push('schedule.type must be "interval" or "daily"');

  return errors;
}

/** Server-local `YYYY-MM-DD` of a date (the runsToday rollover key). */
export function automationDateKey(d: Date): string {
  const mm = (d.getMonth() + 1).toString().padStart(2, "0");
  const dd = d.getDate().toString().padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/**
 * The next fire strictly after `from`.
 * Interval: `from + everyMinutes` — pass the previous nextRunAt as `from` to preserve phase.
 * Daily: the next server-local HH:MM occurrence (today if still ahead), honouring weekdays (0 = Sunday).
 * Server-local DST semantics (via the Date constructor): a daily time inside the
 * spring-forward gap resolves to the shifted-forward local time (+gap, e.g. 02:30 ->
 * 03:30), and an ambiguous fall-back time resolves to its first occurrence, so the
 * second 01:30 is skipped. No behaviour change — pinned by tests.
 */
export function nextRunAfter(schedule: AutomationSchedule, from: Date): Date {
  if (schedule.type === "interval") return new Date(from.getTime() + schedule.everyMinutes * 60_000);
  const [hh, mm] = schedule.time.split(":").map(Number);
  const weekdays = schedule.weekdays?.length ? new Set(schedule.weekdays) : null;
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(from.getFullYear(), from.getMonth(), from.getDate() + offset, hh!, mm!, 0, 0);
    if (candidate.getTime() <= from.getTime()) continue;
    if (!weekdays || weekdays.has(candidate.getDay())) return candidate;
  }
  // Unreachable for a validated schedule (a weekday recurs within 7 days); fall back to +8 days.
  return new Date(from.getFullYear(), from.getMonth(), from.getDate() + 8, hh!, mm!, 0, 0);
}
