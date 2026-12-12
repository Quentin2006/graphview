// Shared (browser + server) types, caps and pure helpers for per-project lessons learned from runs.
// No file I/O and no hashing here: storage lives in server/lessons.ts (a project-private JSON file).

/**
 * What a lesson is about. The first group mirrors RaiseKind (engine/raise.ts) without importing it
 * (that module is server-only); keep the two lists in sync when a raise kind is added.
 */
export type LessonKind =
  | "node-failed" | "check-failed" | "loop-exhausted" | "max-attempts" | "conflict" | "contract"
  | "changes-requested" | "base-moved" | "merge-denied"
  | "retry-succeeded" | "architect-intervention" | "token-budget" | "manual";

export const LESSON_KINDS: readonly LessonKind[] = [
  "node-failed", "check-failed", "loop-exhausted", "max-attempts", "conflict", "contract",
  "changes-requested", "base-moved", "merge-denied",
  "retry-succeeded", "architect-intervention", "token-budget", "manual",
];

const LESSON_KIND_SET: ReadonlySet<string> = new Set(LESSON_KINDS);
export const isLessonKind = (v: unknown): v is LessonKind => typeof v === "string" && LESSON_KIND_SET.has(v);

export type LessonOrigin = "extractor" | "bootstrap" | "user";
export type LessonStatus = "active" | "dismissed";

export interface LessonEvidence {
  graph: string;
  node?: string;
  nodeKind?: string;
  /** ≤300 chars, redacted, single line, project-relative paths only. */
  snippet?: string;
  attempts?: number;
  route?: string;
  at: string;
}

export interface Lesson {
  /** 16 hex, derived from kind + signature (never a file name). */
  id: string;
  kind: LessonKind;
  /** ≤120, one line. */
  title: string;
  /** ≤500, templated advice. */
  body: string;
  origin: LessonOrigin;
  /** dismissed is a tombstone: extraction never resurrects it. */
  status: LessonStatus;
  /** Distinct sourceKeys that produced this lesson. */
  support: number;
  /** Distinct graphs seen in the retained evidence. */
  distinctGraphs: number;
  /** Newest first, at most 10. */
  evidence: LessonEvidence[];
  /** Dedupe ring of run fingerprints, at most 500. */
  sourceKeys: string[];
  firstSeenAt: string;
  lastSeenAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface LessonsFile { version: 1; lessons: Lesson[] }

export interface LessonsCounts { total: number; active: number; dismissed: number; byKind: Record<string, number> }

// ---- caps ---------------------------------------------------------------------------------------------------
export const LESSONS_MAX = 300;
export const LESSON_EVIDENCE_MAX = 10;
export const LESSON_SOURCE_KEYS_MAX = 500;
export const LESSON_TITLE_MAX = 120;
export const LESSON_BODY_MAX = 500;
export const LESSON_SNIPPET_MAX = 300;
/** Prompt injection caps (used by the Architect prompt in a later PR). */
export const LESSON_PROMPT_MAX_LESSONS = 20;
export const LESSON_PROMPT_MAX_CHARS = 4_000;
/** An Architect intervention is only delivered once it recurred in this many distinct runs. */
export const LESSON_INTERVENTION_MIN_SUPPORT = 2;

/** 16 hex characters: the shape of every lesson id. */
export const LESSON_ID_RE = /^[0-9a-f]{16}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === "string";
const isInt = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;

/** Collapse control characters and runs of whitespace to one line. */
export const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();

/** Clip to `max` characters, marking the cut with an ellipsis. */
export const clipText = (s: string, max: number): string => (s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`);

export type LessonWriteCheck = { ok: true; value: { title: string; body: string } } | { ok: false; errors: string[] };

/** Validate a user-written lesson (POST /lessons body). */
export function checkLessonWrite(raw: unknown): LessonWriteCheck {
  if (!isRecord(raw)) return { ok: false, errors: ["lesson must be an object"] };
  const errors: string[] = [];
  const title = isString(raw.title) ? oneLine(raw.title) : "";
  if (!title) errors.push("title must be a non-empty string");
  else if (title.length > LESSON_TITLE_MAX) errors.push(`title must be at most ${LESSON_TITLE_MAX} characters`);
  let body = "";
  if (raw.body !== undefined) {
    if (!isString(raw.body)) errors.push("body must be a string");
    else body = raw.body.trim();
  }
  if (body.length > LESSON_BODY_MAX) errors.push(`body must be at most ${LESSON_BODY_MAX} characters`);
  return errors.length ? { ok: false, errors } : { ok: true, value: { title, body } };
}

export type LessonPatch = { title?: string; body?: string; status?: LessonStatus };

/** Validate a PATCH /lessons/:id body: at least one of title, body, status. */
export function checkLessonPatch(raw: unknown): { ok: true; value: LessonPatch } | { ok: false; errors: string[] } {
  if (!isRecord(raw)) return { ok: false, errors: ["patch must be an object"] };
  const errors: string[] = [];
  const value: LessonPatch = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    if (k === "title") {
      const title = isString(v) ? oneLine(v) : "";
      if (!title) errors.push("title must be a non-empty string");
      else if (title.length > LESSON_TITLE_MAX) errors.push(`title must be at most ${LESSON_TITLE_MAX} characters`);
      else value.title = title;
    } else if (k === "body") {
      if (!isString(v)) errors.push("body must be a string");
      else if (v.trim().length > LESSON_BODY_MAX) errors.push(`body must be at most ${LESSON_BODY_MAX} characters`);
      else value.body = v.trim();
    } else if (k === "status") {
      if (v !== "active" && v !== "dismissed") errors.push('status must be "active" or "dismissed"');
      else value.status = v;
    } else errors.push(`unknown lesson field "${k}"`);
  }
  if (!errors.length && value.title === undefined && value.body === undefined && value.status === undefined)
    errors.push("patch must set at least one of title, body, status");
  return errors.length ? { ok: false, errors } : { ok: true, value };
}

function evidenceProblem(e: unknown, i: number): string | null {
  if (!isRecord(e)) return `evidence[${i}] must be an object`;
  if (!isString(e.graph) || !e.graph) return `evidence[${i}].graph must be a non-empty string`;
  if (!isString(e.at)) return `evidence[${i}].at must be a string`;
  if (e.node !== undefined && !isString(e.node)) return `evidence[${i}].node must be a string`;
  if (e.nodeKind !== undefined && !isString(e.nodeKind)) return `evidence[${i}].nodeKind must be a string`;
  if (e.route !== undefined && !isString(e.route)) return `evidence[${i}].route must be a string`;
  if (e.attempts !== undefined && !isInt(e.attempts, 0)) return `evidence[${i}].attempts must be a non-negative integer`;
  if (e.snippet !== undefined && (!isString(e.snippet) || e.snippet.length > LESSON_SNIPPET_MAX))
    return `evidence[${i}].snippet must be a string of at most ${LESSON_SNIPPET_MAX} characters`;
  return null;
}

/** Validate one stored lesson (tolerant of unknown extra fields, strict on the ones we use). */
export function lessonProblem(raw: unknown): string | null {
  if (!isRecord(raw)) return "lesson must be an object";
  if (!isString(raw.id) || !LESSON_ID_RE.test(raw.id)) return "lesson id must be 16 hex characters";
  if (!isLessonKind(raw.kind)) return "lesson kind is invalid";
  if (!isString(raw.title) || !raw.title.trim() || raw.title.length > LESSON_TITLE_MAX) return `lesson title must be 1..${LESSON_TITLE_MAX} characters`;
  if (!isString(raw.body) || raw.body.length > LESSON_BODY_MAX) return `lesson body must be at most ${LESSON_BODY_MAX} characters`;
  if (raw.origin !== "extractor" && raw.origin !== "bootstrap" && raw.origin !== "user") return "lesson origin is invalid";
  if (raw.status !== "active" && raw.status !== "dismissed") return "lesson status is invalid";
  if (!isInt(raw.support, 1)) return "lesson support must be a positive integer";
  if (!isInt(raw.distinctGraphs, 0)) return "lesson distinctGraphs must be a non-negative integer";
  if (!Array.isArray(raw.evidence) || raw.evidence.length > LESSON_EVIDENCE_MAX) return `lesson evidence must be at most ${LESSON_EVIDENCE_MAX} items`;
  for (let i = 0; i < raw.evidence.length; i++) {
    const p = evidenceProblem(raw.evidence[i], i);
    if (p) return p;
  }
  if (!Array.isArray(raw.sourceKeys) || raw.sourceKeys.length > LESSON_SOURCE_KEYS_MAX || raw.sourceKeys.some((k) => !isString(k)))
    return `lesson sourceKeys must be at most ${LESSON_SOURCE_KEYS_MAX} strings`;
  for (const k of ["firstSeenAt", "lastSeenAt", "createdAt", "updatedAt"] as const) {
    if (!isString(raw[k])) return `lesson ${k} must be a string`;
  }
  return null;
}

/** Validate a parsed lessons.json; a failing file is quarantined by the store, never partially used. */
export function checkLessonsFile(raw: unknown): { ok: true; value: LessonsFile } | { ok: false; errors: string[] } {
  if (!isRecord(raw)) return { ok: false, errors: ["lessons file must be an object"] };
  if (raw.version !== 1) return { ok: false, errors: ["lessons file version must be 1"] };
  if (!Array.isArray(raw.lessons)) return { ok: false, errors: ["lessons file lessons must be an array"] };
  const errors: string[] = [];
  const ids = new Set<string>();
  raw.lessons.forEach((l, i) => {
    const p = lessonProblem(l);
    if (p) { errors.push(`lessons[${i}]: ${p}`); return; }
    const id = (l as Lesson).id;
    if (ids.has(id)) errors.push(`lessons[${i}]: duplicate id ${id}`);
    ids.add(id);
  });
  return errors.length ? { ok: false, errors } : { ok: true, value: { version: 1, lessons: raw.lessons as Lesson[] } };
}

/**
 * Keep at most `max` lessons by dropping the lowest (support, lastSeenAt) extractor lessons.
 * User-authored lessons and dismissed tombstones are never victims: pruning a tombstone would let
 * the next extraction re-create it active. The result can exceed `max` when those fill the store.
 * Survivors keep their order.
 */
export function pruneLessons(lessons: readonly Lesson[], max = LESSONS_MAX): Lesson[] {
  if (lessons.length <= max) return [...lessons];
  const victims = new Set(
    lessons
      .filter((l) => l.status === "active" && l.origin !== "user")
      .sort((a, b) => a.support - b.support || a.lastSeenAt.localeCompare(b.lastSeenAt))
      .slice(0, lessons.length - max)
      .map((l) => l.id),
  );
  return lessons.filter((l) => !victims.has(l.id));
}

/** Whether a lesson may be injected into a prompt: active, and recurring enough for interventions. */
export const lessonDeliverable = (l: Lesson): boolean =>
  l.status === "active" && (l.kind !== "architect-intervention" || l.support >= LESSON_INTERVENTION_MIN_SUPPORT);

/** Counts by status and kind, for the API view and the Settings tab. */
export function lessonCounts(lessons: readonly Lesson[]): LessonsCounts {
  const byKind: Record<string, number> = {};
  for (const l of lessons) byKind[l.kind] = (byKind[l.kind] ?? 0) + 1;
  const dismissed = lessons.filter((l) => l.status === "dismissed").length;
  return { total: lessons.length, active: lessons.length - dismissed, dismissed, byKind };
}
