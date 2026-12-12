import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArchitectAction } from "../shared/runstate.ts";
import { LESSON_SOURCE_KEYS_MAX, type Lesson } from "../shared/lessons.ts";
import type { Graph } from "../shared/types.ts";
import type { LessonRunInput } from "./engine/lessons-extract.ts";
import { LessonsError, LessonsStore, lessonId, runSourceKey } from "./lessons.ts";

let dir: string;

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "graphview-lessons-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const graph: Graph = { name: "demo", goal: "g", version: 1, nodes: [], edges: [] };

const stored = (i: number, over: Partial<Lesson> = {}): Lesson => ({
  id: i.toString(16).padStart(16, "0"), kind: "manual", title: `t${i}`, body: "", origin: "user", status: "active",
  support: 1, distinctGraphs: 0, evidence: [], sourceKeys: [],
  firstSeenAt: "2026-01-01T00:00:00.000Z", lastSeenAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
});
const seed = (lessons: Lesson[]) => writeFileSync(join(dir, "lessons.json"), JSON.stringify({ version: 1, lessons }));
const action = (id: string, tool = "pause_run"): ArchitectAction =>
  ({ id, time: "2026-01-01T00:00:00.000Z", tool, title: tool, reasoning: "", details: "" });

const run = (over: Partial<LessonRunInput> = {}): LessonRunInput => {
  const finishedAt = over.finishedAt ?? "2026-01-01T00:00:00.000Z";
  return {
    status: "done", finishedAt,
    nodes: { a: { status: "failed", failure: "check failed", finishedAt } },
    inbox: [{ kind: "raise", node: "a", reason: "check-failed" }],
    ...over,
  };
};

const store = () => new LessonsStore({ dir });

describe("lessonId and runSourceKey", () => {
  it("derives stable 16 hex ids from kind and signature", () => {
    expect(lessonId("check-failed", "x")).toMatch(/^[0-9a-f]{16}$/);
    expect(lessonId("check-failed", "x")).toBe(lessonId("check-failed", "x"));
    expect(lessonId("check-failed", "x")).not.toBe(lessonId("check-failed", "y"));
    expect(lessonId("check-failed", "x")).not.toBe(lessonId("node-failed", "x"));
  });

  it("fingerprints a run stably, and differently after a re-run", () => {
    const a = runSourceKey(graph, run());
    expect(a).toBe(runSourceKey(graph, run()));
    expect(a).not.toBe(runSourceKey(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" })));
  });

  it("includes the Architect actions, not just their count", () => {
    expect(runSourceKey(graph, run(), [action("a1")])).not.toBe(runSourceKey(graph, run(), [action("a2")]));
    expect(runSourceKey(graph, run(), [action("a1"), action("a2", "edit_graph")]))
      .toBe(runSourceKey(graph, run(), [action("a2", "edit_graph"), action("a1")]));
  });
});

describe("LessonsStore CRUD", () => {
  it("adds, lists, patches and clears", async () => {
    const s = store();
    const added = await s.add({ title: "Fix checks", body: "Read the output." });
    expect(added).toMatchObject({ kind: "manual", origin: "user", status: "active", support: 1 });
    expect(await s.list()).toHaveLength(1);

    const patched = await s.patch(added.id, { status: "dismissed", title: "Renamed" });
    expect(patched).toMatchObject({ status: "dismissed", title: "Renamed" });
    expect((await s.get(added.id))!.status).toBe("dismissed");

    expect(await s.clear()).toBe(1);
    expect(await s.clear()).toBe(0);
    expect(await s.list()).toEqual([]);
  });

  it("rejects bad input and unknown ids", async () => {
    const s = store();
    await expect(s.add({ title: "" })).rejects.toMatchObject({ status: 400 });
    await expect(s.patch("0123456789abcdef", { title: "x" })).rejects.toMatchObject({ status: 404 });
    await expect(s.patch("0123456789abcdef", {})).rejects.toBeInstanceOf(LessonsError);
  });

  it("returns 409 when the store is full", async () => {
    seed(Array.from({ length: 300 }, (_, i) => stored(i)));
    await expect(store().add({ title: "one more" })).rejects.toMatchObject({ status: 409 });
  });
});

describe("LessonsStore extraction", () => {
  it("dedupes a replayed run by sourceKey", async () => {
    const s = store();
    expect(await s.extractForGraph(graph, run())).toEqual({ added: 1, updated: 0, total: 1 });
    expect(await s.extractForGraph(graph, run())).toEqual({ added: 0, updated: 0, total: 1 });
    const [lesson] = await s.list();
    expect(lesson).toMatchObject({ kind: "check-failed", support: 1, origin: "extractor" });
  });

  it("grows support when a different run hits the same lesson", async () => {
    const s = store();
    await s.extractForGraph(graph, run());
    await s.extractForGraph(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" }));
    const [lesson] = await s.list();
    expect(lesson!.support).toBe(2);
    expect(lesson!.sourceKeys).toHaveLength(2);
  });

  it("never resurrects a dismissed tombstone", async () => {
    const s = store();
    await s.extractForGraph(graph, run());
    const [lesson] = await s.list();
    await s.patch(lesson!.id, { status: "dismissed" });
    await s.extractForGraph(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" }));
    expect((await s.get(lesson!.id))!.status).toBe("dismissed");
  });

  it("never prunes user lessons at the cap", async () => {
    seed(Array.from({ length: 300 }, (_, i) => stored(i)));
    await store().extractForGraph(graph, run());
    const lessons = await store().list();
    expect(lessons.filter((l) => l.origin === "user")).toHaveLength(300);
    // The new extractor lesson is the victim instead, so the cap still holds.
    expect(lessons).toHaveLength(300);
  });

  it("never prunes a dismissed tombstone at the cap, so it stays dismissed", async () => {
    const target = lessonId("check-failed", "check-failed|agent|a");
    const seedLessons = Array.from({ length: 299 }, (_, i) => stored(i));
    seedLessons.push(stored(999, { id: target, kind: "check-failed", origin: "extractor", status: "dismissed" }));
    seed(seedLessons);
    await store().extractForGraph(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" }));
    await store().extractForGraph(graph, run({ finishedAt: "2026-01-03T00:00:00.000Z" }));
    expect((await store().get(target))!.status).toBe("dismissed");
  });

  it("keeps the sourceKeys ring bounded", async () => {
    // A hand-seeded lesson already at the ring cap gets one more key: the oldest is shifted out.
    const target = lessonId("check-failed", "check-failed|agent|a");
    const keys = Array.from({ length: LESSON_SOURCE_KEYS_MAX }, (_, i) => `old-${i}`);
    seed([stored(0, {
      id: target, kind: "check-failed", origin: "extractor", support: LESSON_SOURCE_KEYS_MAX, sourceKeys: keys,
    })]);
    await store().extractForGraph(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" }));
    const lesson = (await store().get(target))!;
    expect(lesson.sourceKeys).toHaveLength(LESSON_SOURCE_KEYS_MAX);
    expect(lesson.sourceKeys).not.toContain("old-0");
    expect(lesson.sourceKeys.at(-1)).toBe(runSourceKey(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" })));
  });

  it("serializes concurrent extractions", async () => {
    const s = store();
    await Promise.all([
      s.extractForGraph(graph, run()),
      s.extractForGraph(graph, run({ finishedAt: "2026-01-02T00:00:00.000Z" })),
    ]);
    const [lesson] = await s.list();
    expect(lesson!.support).toBe(2);
  });

  it("keeps projects isolated", async () => {
    const other = mkdtempSync(join(tmpdir(), "graphview-lessons-other-"));
    try {
      await store().extractForGraph(graph, run());
      expect(await new LessonsStore({ dir: other }).list()).toEqual([]);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("LessonsStore corrupt file", () => {
  it("quarantines and starts empty", async () => {
    writeFileSync(join(dir, "lessons.json"), "{not json");
    expect(await store().list()).toEqual([]);
    expect(existsSync(join(dir, "lessons.json"))).toBe(false);
    expect(readdirSync(dir).some((f) => f.startsWith("lessons.json.bad-"))).toBe(true);
  });

  it("quarantines a parseable but invalid file", async () => {
    writeFileSync(join(dir, "lessons.json"), JSON.stringify({ version: 1, lessons: [{ id: "nope" }] }));
    expect(await store().list()).toEqual([]);
    expect(existsSync(join(dir, "lessons.json"))).toBe(false);
    expect(readdirSync(dir).some((f) => f.startsWith("lessons.json.bad-"))).toBe(true);
  });

  it("quarantines every corruption under its own name", async () => {
    writeFileSync(join(dir, "lessons.json"), "{first");
    expect(await store().list()).toEqual([]);
    writeFileSync(join(dir, "lessons.json"), "{second");
    expect(await store().list()).toEqual([]);
    const bad = readdirSync(dir).filter((f) => f.startsWith("lessons.json.bad-"));
    expect(bad).toHaveLength(2);
    expect(bad.map((f) => readFileSync(join(dir, f), "utf8")).sort()).toEqual(["{first", "{second"]);
  });
});
