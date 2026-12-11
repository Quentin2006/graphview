// Per-project lessons store: one project-private lessons.json in projectDataDir(), atomic writes,
// one in-process mutation queue. Lessons are machine state, never part of the synced repo.
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  LESSON_EVIDENCE_MAX, LESSON_SOURCE_KEYS_MAX, LESSONS_MAX, checkLessonPatch, checkLessonWrite, checkLessonsFile,
  pruneLessons, type Lesson, type LessonEvidence, type LessonOrigin, type LessonPatch, type LessonsFile,
} from "../shared/lessons.ts";
import type { Graph } from "../shared/types.ts";
import type { ArchitectAction } from "../shared/runstate.ts";
import { projectDataDir } from "./engine/paths.ts";
import { extractLessons, type LessonRunInput } from "./engine/lessons-extract.ts";
import { writeAtomic } from "./fsutil.ts";

/** Bad lessons input; `errors` go to the client as {errors}. */
export class LessonsError extends Error {
  readonly errors: string[];
  readonly status: 400 | 404 | 409;
  constructor(errors: string[] | string, status: 400 | 404 | 409 = 400) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list.join("; "));
    this.errors = list;
    this.status = status;
  }
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

/** 16 hex id from a lesson's kind and content signature. Never a file name. */
export const lessonId = (kind: string, signature: string): string => sha(`${kind}|${signature}`).slice(0, 16);

/**
 * Fingerprint of one run: stable across restarts and replays, so a lesson is counted once per run.
 * The per-node digest includes finishedAt/attempt/status; a reopen + re-run gets a new key.
 */
export function runSourceKey(graph: Graph, run: LessonRunInput, actions: readonly ArchitectAction[] = []): string {
  const nodes = Object.keys(run.nodes).sort()
    .map((id) => {
      const n = run.nodes[id]!;
      return `${id}:${n.status}:${n.attempt ?? 0}:${n.finishedAt ?? ""}`;
    })
    .join(",");
  const acted = actions.map((a) => `${a.tool}:${a.id}`).sort().join(",");
  return sha(`${graph.name}|${graph.version}|${run.status}|${nodes}|${acted}`);
}

const evidenceKey = (e: LessonEvidence): string => `${e.graph}|${e.node ?? ""}|${e.at}|${e.attempts ?? ""}`;

/** Newest evidence first, deduped by graph/node/time, capped. */
function pushEvidence(evidence: readonly LessonEvidence[], next: LessonEvidence): LessonEvidence[] {
  return [next, ...evidence.filter((e) => evidenceKey(e) !== evidenceKey(next))].slice(0, LESSON_EVIDENCE_MAX);
}

const distinctGraphs = (evidence: readonly LessonEvidence[]): number => new Set(evidence.map((e) => e.graph)).size;

const byRank = (a: Lesson, b: Lesson): number => b.support - a.support || b.lastSeenAt.localeCompare(a.lastSeenAt) || a.title.localeCompare(b.title);

const warnedMalformed = new Set<string>();

export interface LessonsStoreOptions {
  /** Project root: the file lives in projectDataDir(projectDir). */
  projectDir?: string;
  /** Explicit directory override (tests); takes precedence over projectDir. */
  dir?: string;
}

/** File-backed lessons. Reads go to disk; every mutation runs through one queue. */
export class LessonsStore {
  readonly file: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(projectDirOrOptions: string | LessonsStoreOptions) {
    const options = typeof projectDirOrOptions === "string" ? { projectDir: projectDirOrOptions } : projectDirOrOptions;
    const dir = options.dir ?? (options.projectDir !== undefined ? projectDataDir(options.projectDir) : undefined);
    if (dir === undefined || dir.trim() === "") throw new LessonsError("lessons store needs a projectDir or dir");
    this.file = join(resolve(dir), "lessons.json");
  }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  /**
   * Tolerant load: absence is empty; a corrupt file (bad JSON or failed validation) is quarantined and
   * replaced by an empty store. Any other read error (EACCES, EISDIR, ...) propagates.
   */
  private async load(): Promise<LessonsFile> {
    let text: string;
    try {
      text = await readFile(this.file, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, lessons: [] };
      throw e;
    }
    let problem: string;
    try {
      const checked = checkLessonsFile(JSON.parse(text));
      if (checked.ok) return checked.value;
      problem = checked.errors.join("; ");
    } catch (e) {
      problem = (e as Error).message;
    }
    // Quarantine every corruption under a unique name; the warn-once set only silences the log.
    const bad = `${this.file}.bad-${Date.now()}-${randomUUID().slice(0, 8)}`;
    await rename(this.file, bad).catch(() => {});
    if (!warnedMalformed.has(this.file)) {
      warnedMalformed.add(this.file);
      console.warn(`[graphview] quarantined unreadable lessons file to ${bad}: ${problem}`);
    }
    return { version: 1, lessons: [] };
  }

  private async save(file: LessonsFile): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    await writeAtomic(this.file, `${JSON.stringify(file, null, 2)}\n`);
    await chmod(this.file, 0o600).catch(() => {});
  }

  /** All lessons, ranked by support then recency. */
  list(): Promise<Lesson[]> {
    return this.serialize(async () => (await this.load()).lessons.sort(byRank));
  }

  get(id: string): Promise<Lesson | undefined> {
    return this.serialize(async () => (await this.load()).lessons.find((l) => l.id === id));
  }

  /** Add a user lesson. At the cap this is a 409 (the user must dismiss or clear something first). */
  add(raw: unknown): Promise<Lesson> {
    return this.serialize(async () => {
      const checked = checkLessonWrite(raw);
      if (!checked.ok) throw new LessonsError(checked.errors);
      const file = await this.load();
      if (file.lessons.length >= LESSONS_MAX) throw new LessonsError(`the project already has ${LESSONS_MAX} lessons; dismiss or clear some first`, 409);
      const now = new Date().toISOString();
      const lesson: Lesson = {
        // User lessons are not content-deduped: a random suffix keeps two identical adds distinct.
        id: lessonId("manual", `${checked.value.title}|${checked.value.body}|${randomUUID()}`),
        kind: "manual", title: checked.value.title, body: checked.value.body,
        origin: "user", status: "active", support: 1, distinctGraphs: 0,
        evidence: [], sourceKeys: [], firstSeenAt: now, lastSeenAt: now, createdAt: now, updatedAt: now,
      };
      file.lessons.push(lesson);
      await this.save(file);
      return lesson;
    });
  }

  /** Edit title/body or dismiss/restore. 404 on an unknown id. */
  patch(id: string, raw: unknown): Promise<Lesson> {
    return this.serialize(async () => {
      const checked = checkLessonPatch(raw);
      if (!checked.ok) throw new LessonsError(checked.errors);
      const file = await this.load();
      const lesson = file.lessons.find((l) => l.id === id);
      if (!lesson) throw new LessonsError(`no lesson with id ${id}`, 404);
      const patch: LessonPatch = checked.value;
      if (patch.title !== undefined) lesson.title = patch.title;
      if (patch.body !== undefined) lesson.body = patch.body;
      if (patch.status !== undefined) lesson.status = patch.status;
      lesson.updatedAt = new Date().toISOString();
      await this.save(file);
      return lesson;
    });
  }

  /** Remove every lesson. Idempotent; returns how many were removed. */
  clear(): Promise<number> {
    return this.serialize(async () => {
      const file = await this.load();
      const removed = file.lessons.length;
      await this.save({ version: 1, lessons: [] });
      return removed;
    });
  }

  /**
   * Extract lessons from one finished run and merge them in. Dedupe is by sourceKey, so re-running
   * the same run (restart, replay, bootstrap sweep) adds nothing. Dismissed lessons stay dismissed.
   */
  extractForGraph(
    graph: Graph, run: LessonRunInput, origin: LessonOrigin = "extractor", actions: readonly ArchitectAction[] = [],
  ): Promise<{ added: number; updated: number; total: number }> {
    return this.serialize(async () => {
      const now = new Date().toISOString();
      const drafts = extractLessons(graph, run, actions, now);
      if (!drafts.length) {
        const file = await this.load();
        return { added: 0, updated: 0, total: file.lessons.length };
      }
      const sourceKey = runSourceKey(graph, run, actions);
      const file = await this.load();
      let added = 0, updated = 0;

      for (const draft of drafts) {
        const id = lessonId(draft.kind, draft.signature);
        const existing = file.lessons.find((l) => l.id === id);
        if (!existing) {
          file.lessons.push({
            id, kind: draft.kind, title: draft.title, body: draft.body, origin,
            status: "active", support: 1, distinctGraphs: distinctGraphs([draft.evidence]),
            evidence: [draft.evidence], sourceKeys: [sourceKey],
            firstSeenAt: now, lastSeenAt: now, createdAt: now, updatedAt: now,
          });
          added++;
          continue;
        }
        // A restart/replay of the same run changes nothing (and must not change the digest timestamp).
        if (existing.sourceKeys.includes(sourceKey)) continue;
        existing.sourceKeys.push(sourceKey);
        if (existing.sourceKeys.length > LESSON_SOURCE_KEYS_MAX) existing.sourceKeys.shift();
        existing.support = existing.sourceKeys.length;
        existing.evidence = pushEvidence(existing.evidence, draft.evidence);
        existing.distinctGraphs = distinctGraphs(existing.evidence);
        // Tombstone wins: extraction never flips status back.
        existing.lastSeenAt = now;
        existing.updatedAt = now;
        updated++;
      }

      const lessons = pruneLessons(file.lessons);
      await this.save({ version: 1, lessons });
      return { added, updated, total: lessons.length };
    });
  }
}
