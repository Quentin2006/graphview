// Shared (browser + server) types and pure helpers for the repo steward: an opt-in,
// propose-only scan of a project that may suggest a graph. Storage, scanning and the
// LLM turn live in server/steward.ts; this file only describes the data and validates it.
import { AUTOMATION_DAILY_TIME_RE, AUTOMATION_MAX_INTERVAL_MINUTES, type AutomationSchedule } from "./automations.ts";
import { splitModelRef } from "./settings.ts";

/** Steward schedules are much less frequent than automation ones: a scan can run an LLM turn. */
export const STEWARD_MIN_INTERVAL_MINUTES = 360;
export const STEWARD_MAX_HISTORY = 50;
export const STEWARD_MAX_DISMISSED = 50;
/** A finding's detail is one capped line: never a file or commit-message body. */
export const STEWARD_MAX_DETAIL = 200;
/** A dismissed fingerprint suppresses proposals for this long. */
export const STEWARD_DISMISSAL_DAYS = 7;
export const STEWARD_THRESHOLD_BOUNDS = { min: 1, max: 1000 } as const;

export const STEWARD_CHECK_IDS = ["git-dirty", "stale-drafts", "todo-density", "failed-runs"] as const;
export type StewardCheckId = (typeof STEWARD_CHECK_IDS)[number];

export type StewardSeverity = "info" | "warn" | "high";

export type ScanOutcome =
  | "clean"
  | "below-threshold"
  | "skipped-duplicate"
  | "skipped-pending"
  | "skipped-running"
  | "skipped-cap"
  | "proposed"
  | "no-proposal"
  | "error"
  | "timed-out"
  | "interrupted";

export interface StewardConfig {
  id: string;
  projectId: string;
  enabled: boolean;
  schedule: AutomationSchedule;
  checks: StewardCheckId[];
  /** Model override for the steward turn; absent = the Architect model. */
  model?: string;
  /** Minimum findings before a scan may propose. */
  threshold: number;
}

/** Counts, paths and git facts only; `detail` is at most STEWARD_MAX_DETAIL characters. */
export interface StewardFinding {
  id: string;
  severity: StewardSeverity;
  path?: string;
  count?: number;
  detail: string;
}

export interface StewardScanRecord {
  id: string;
  projectId: string;
  trigger: "schedule" | "manual";
  startedAt: string;
  headSha: string;
  fingerprint: string;
  findings: StewardFinding[];
  outcome: ScanOutcome;
  graphName?: string;
  message?: string;
}

export interface StewardDismissal {
  fingerprint: string;
  at: string;
}

export interface StewardState {
  version: 1;
  projects: Record<string, StewardConfig>;
  scans: StewardScanRecord[];
  dismissed: StewardDismissal[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Same schedule shape as automations, with the steward's higher interval floor. */
function checkStewardSchedule(schedule: unknown, errors: string[]): void {
  if (!isObj(schedule)) { errors.push("schedule must be an object"); return; }
  if (schedule.type === "interval") {
    const m = schedule.everyMinutes;
    if (typeof m !== "number" || !Number.isInteger(m) || m < STEWARD_MIN_INTERVAL_MINUTES || m > AUTOMATION_MAX_INTERVAL_MINUTES)
      errors.push(`schedule.everyMinutes must be an integer between ${STEWARD_MIN_INTERVAL_MINUTES} and ${AUTOMATION_MAX_INTERVAL_MINUTES}`);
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
}

/** Validate a steward config (create body or merged update). Empty means valid; existence is the server's check. */
export function checkStewardConfig(input: unknown): string[] {
  if (!isObj(input)) return ["steward config must be an object"];
  const errors: string[] = [];

  if (typeof input.id !== "string" || input.id.trim() === "") errors.push("id must be a non-empty string");
  if (typeof input.projectId !== "string" || input.projectId.trim() === "") errors.push("projectId must be a non-empty string");
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") errors.push("enabled must be true or false");

  checkStewardSchedule(input.schedule, errors);

  const checks = input.checks;
  if (!Array.isArray(checks) || checks.length === 0) errors.push("checks must be a non-empty list");
  else {
    const known = STEWARD_CHECK_IDS as readonly unknown[];
    if (checks.some((c) => !known.includes(c))) errors.push(`checks must only contain ${STEWARD_CHECK_IDS.join(", ")}`);
    else if (new Set(checks).size !== checks.length) errors.push("checks must not contain duplicates");
  }

  if (input.model !== undefined) {
    const ref = typeof input.model === "string" ? splitModelRef(input.model) : undefined;
    if (!ref || /\s/.test(ref.provider) || /\s/.test(ref.id))
      errors.push('model must be a non-empty "provider/model" string without whitespace');
  }

  const t = input.threshold;
  const b = STEWARD_THRESHOLD_BOUNDS;
  if (typeof t !== "number" || !Number.isInteger(t) || t < b.min || t > b.max)
    errors.push(`threshold must be an integer between ${b.min} and ${b.max}`);

  return errors;
}

/** One-line finding detail: control/format/bidi/separator characters stripped, capped at STEWARD_MAX_DETAIL code points. */
export function stewardDetail(text: string): string {
  const cleaned = text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ").trim();
  // Array.from iterates code points, so truncation never splits a surrogate pair.
  return Array.from(cleaned).slice(0, STEWARD_MAX_DETAIL).join("");
}

const K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

/**
 * Browser-safe SHA-256 hex. shared/ is bundled for the client too, so node:crypto is not
 * available here; this is the one primitive the fingerprint needs.
 */
export function sha256Hex(text: string): string {
  const bytes = new TextEncoder().encode(text);
  const bitLen = bytes.length * 8;
  const total = Math.ceil((bytes.length + 9) / 64) * 64;
  const data = new Uint8Array(total);
  data.set(bytes);
  data[bytes.length] = 0x80;
  const view = new DataView(data.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 0x1_0000_0000), false);
  view.setUint32(total - 4, bitLen >>> 0, false);

  const h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h[0]!, b = h[1]!, c = h[2]!, d = h[3]!, e = h[4]!, f = h[5]!, g = h[6]!, hh = h[7]!;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0]! + a) >>> 0; h[1] = (h[1]! + b) >>> 0; h[2] = (h[2]! + c) >>> 0; h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0; h[5] = (h[5]! + f) >>> 0; h[6] = (h[6]! + g) >>> 0; h[7] = (h[7]! + hh) >>> 0;
  }
  return h.map((x) => x.toString(16).padStart(8, "0")).join("");
}

const canonical = (values: readonly string[]): string[] => [...new Set(values)].sort();

/**
 * Dedupe key of one scan: the same git facts and findings always hash the same, and any
 * new HEAD, dirty path, failed graph or finding id changes it (order and repeats do not).
 */
export function stewardFingerprint(headSha: string, dirtyPaths: readonly string[], failedNames: readonly string[], findingIds: readonly string[]): string {
  return sha256Hex(JSON.stringify([headSha, canonical(dirtyPaths), canonical(failedNames), canonical(findingIds)]));
}

/** True when this fingerprint was dismissed less than STEWARD_DISMISSAL_DAYS ago. */
export function isStewardDismissed(dismissed: readonly StewardDismissal[], fingerprint: string, now: Date): boolean {
  const cutoff = now.getTime() - STEWARD_DISMISSAL_DAYS * 86_400_000;
  return dismissed.some((d) => d.fingerprint === fingerprint && Date.parse(d.at) > cutoff);
}
