// Shared (browser + server) types and pure helpers for automations: a named schedule that
// starts a graph run (existing graph, or a fresh instance of a library template) in a project.
// Storage and firing live in server/automations.ts; this file only validates and computes times.
import { SKILL_NAME_RE } from "./skills.ts";

export const AUTOMATION_MIN_INTERVAL_MINUTES = 15;
export const AUTOMATION_MAX_INTERVAL_MINUTES = 43_200; // 30 days
export const AUTOMATION_MAX_NAME_LENGTH = 80;
export const AUTOMATION_MAX_GOAL_LENGTH = 2_000;
export const AUTOMATION_MIN_EVENT_POLL_MINUTES = 1;
export const AUTOMATION_MAX_EVENT_POLL_MINUTES = 43_200; // 30 days
export const AUTOMATION_MAX_DEBOUNCE_SECONDS = 86_400; // 24h
/** Cap on the raw webhook body the server verifies and accepts. */
export const AUTOMATION_WEBHOOK_MAX_BYTES = 64 * 1024;
/** Fires kept per automation in `history` (oldest dropped first). */
export const AUTOMATION_MAX_HISTORY = 20;

/** Existing graph names (the graph.json folder id rule) and template names (library names). */
export const AUTOMATION_GRAPH_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const AUTOMATION_DAILY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const AUTOMATION_BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

export type AutomationTarget = { kind: "template"; name: string } | { kind: "graph"; name: string };

export type AutomationSchedule =
  | { type: "interval"; everyMinutes: number }
  | { type: "daily"; time: string; weekdays?: number[] };

export type AutomationOutcomeKind = "started" | "skipped-running" | "skipped-cap" | "queued" | "debounced" | "error";
export type AutomationTrigger = "schedule" | "manual" | "overdue" | "webhook" | "graph-finished" | "git-ref";

/** What a fire does when the target's previous run is still running. */
export type AutomationOverlapPolicy = "skip" | "queue-one" | "cancel-running";
export const AUTOMATION_OVERLAP_POLICIES: readonly AutomationOverlapPolicy[] = ["skip", "queue-one", "cancel-running"];

/** Terminal graph status a chaining trigger waits for; "any" matches any of them. */
export type AutomationFinishStatus = "done" | "finished" | "attention" | "any";
export const AUTOMATION_FINISH_STATUSES: readonly AutomationFinishStatus[] = ["done", "finished", "attention", "any"];

export interface AutomationEventOptions {
  /** Defaults to "skip". */
  overlap?: AutomationOverlapPolicy;
  /** Minimum seconds between accepted events; a burst inside the window collapses to one fire. */
  debounceSeconds?: number;
}

export type AutomationEvent =
  | (AutomationEventOptions & { type: "webhook"; /** Server-generated URL secret. */ token?: string; hmacSecret?: string })
  | (AutomationEventOptions & { type: "graph-finished"; graphName: string; status: AutomationFinishStatus })
  | (AutomationEventOptions & { type: "git-ref"; branch: string; everyMinutes: number });

export interface AutomationEventState {
  /** Last observed value: the git commit sha, or the watched graph's status. */
  lastSeen?: string;
  /** ISO of the last accepted event (the debounce anchor). */
  lastEventAt?: string;
  /** One event waiting for the running target (overlap "queue-one"). */
  pending?: { trigger: AutomationTrigger; at: string };
}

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
  /** A schedule, an event trigger, or both. */
  schedule?: AutomationSchedule;
  /** Event trigger: webhook, graph-finished chaining or a git ref change. */
  event?: AutomationEvent;
  eventState?: AutomationEventState;
  /** Overrides the template graph's goal (template targets); a graph target keeps its own goal. */
  goal?: string;
  /** ISO time of the next scheduled fire; null for an event-only automation. */
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastOutcome?: AutomationOutcome;
  /** The last AUTOMATION_MAX_HISTORY fires, oldest first. */
  history?: AutomationOutcome[];
  /** Fires counted today (server-local date); resets when the date rolls over. */
  runsToday: { date: string; count: number };
  /** Dedupe key of the last fire (`schedule:<prevNextRunAt>` or `manual:<at>`), persisted with the outcome. */
  lastTriggerKey?: string;
}

/** Body of POST /automations. `enabled` defaults to true; at least one of schedule/event is required. */
export interface AutomationCreateInput {
  name: string;
  projectId: string;
  enabled?: boolean;
  target: AutomationTarget;
  schedule?: AutomationSchedule;
  event?: AutomationEvent;
  goal?: string;
}

/** Body of PUT /automations/:id: every field optional; `goal: null` clears the override, `schedule: null` / `event: null` clear the trigger. */
export type AutomationPatch = Partial<Omit<AutomationCreateInput, "goal" | "schedule" | "event">> & {
  goal?: string | null;
  schedule?: AutomationSchedule | null;
  event?: AutomationEvent | null;
};

/** Human-readable one-liner for an event trigger (client list). */
export function automationEventText(e: AutomationEvent): string {
  if (e.type === "webhook") return "Webhook";
  if (e.type === "graph-finished") return `When "${e.graphName}" is ${e.status}`;
  return `When branch ${e.branch} moves (every ${e.everyMinutes} min)`;
}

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
  const event = input.event;
  if (schedule === undefined || schedule === null) {
    if (event === undefined || event === null) errors.push("automation needs a schedule or an event trigger");
  } else if (!isObj(schedule)) errors.push("schedule must be an object");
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

  if (event !== undefined && event !== null) errors.push(...checkAutomationEvent(event));

  return errors;
}

/** Validate an event trigger (also used for records loaded from disk). */
export function checkAutomationEvent(event: unknown): string[] {
  if (!isObj(event)) return ["event must be an object"];
  const errors: string[] = [];
  if (event.overlap !== undefined && !(AUTOMATION_OVERLAP_POLICIES as readonly unknown[]).includes(event.overlap))
    errors.push(`event.overlap must be one of ${AUTOMATION_OVERLAP_POLICIES.join(", ")}`);
  if (event.debounceSeconds !== undefined && (!Number.isInteger(event.debounceSeconds) || (event.debounceSeconds as number) < 0 || (event.debounceSeconds as number) > AUTOMATION_MAX_DEBOUNCE_SECONDS))
    errors.push(`event.debounceSeconds must be an integer between 0 and ${AUTOMATION_MAX_DEBOUNCE_SECONDS}`);
  if (event.type === "webhook") {
    if (event.token !== undefined && (typeof event.token !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(event.token)))
      errors.push("event.token must be 16-128 URL-safe characters (server-generated when omitted)");
    if (event.hmacSecret !== undefined && (typeof event.hmacSecret !== "string" || event.hmacSecret.length === 0 || event.hmacSecret.length > 256))
      errors.push("event.hmacSecret must be a non-empty string of at most 256 characters");
  } else if (event.type === "graph-finished") {
    if (typeof event.graphName !== "string" || !AUTOMATION_GRAPH_NAME_RE.test(event.graphName))
      errors.push("event.graphName must be a simple graph identifier (letters, digits, - _)");
    if (!(AUTOMATION_FINISH_STATUSES as readonly unknown[]).includes(event.status))
      errors.push(`event.status must be one of ${AUTOMATION_FINISH_STATUSES.join(", ")}`);
  } else if (event.type === "git-ref") {
    if (typeof event.branch !== "string" || !AUTOMATION_BRANCH_RE.test(event.branch))
      errors.push("event.branch must be a branch name (letters, digits, . _ / -)");
    if (!Number.isInteger(event.everyMinutes) || (event.everyMinutes as number) < AUTOMATION_MIN_EVENT_POLL_MINUTES || (event.everyMinutes as number) > AUTOMATION_MAX_EVENT_POLL_MINUTES)
      errors.push(`event.everyMinutes must be an integer between ${AUTOMATION_MIN_EVENT_POLL_MINUTES} and ${AUTOMATION_MAX_EVENT_POLL_MINUTES}`);
  } else errors.push('event.type must be "webhook", "graph-finished" or "git-ref"');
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
