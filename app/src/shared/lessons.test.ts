import { describe, expect, it } from "vitest";
import {
  LESSON_TITLE_MAX, checkLessonPatch, checkLessonWrite, checkLessonsFile, clipText, lessonCounts, lessonDeliverable,
  oneLine, pruneLessons, type Lesson,
} from "./lessons.ts";

const lesson = (over: Partial<Lesson> = {}): Lesson => ({
  id: "0123456789abcdef", kind: "manual", title: "A lesson", body: "Do the thing.",
  origin: "user", status: "active", support: 1, distinctGraphs: 0, evidence: [], sourceKeys: [],
  firstSeenAt: "2026-01-01T00:00:00.000Z", lastSeenAt: "2026-01-01T00:00:00.000Z",
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", ...over,
});

describe("lesson text helpers", () => {
  it("collapses control characters and whitespace to one line", () => {
    expect(oneLine("  a\n\tb\u0000c  ")).toBe("a b c");
  });

  it("clips with an ellipsis and leaves short text alone", () => {
    expect(clipText("short", 10)).toBe("short");
    expect(clipText("0123456789abc", 10)).toBe("012345678…");
    expect(clipText("0123456789abc", 10).length).toBe(10);
  });
});

describe("checkLessonWrite", () => {
  it("accepts a title and optional body", () => {
    expect(checkLessonWrite({ title: "  Fix checks\n", body: "  Read the output. " })).toEqual({
      ok: true, value: { title: "Fix checks", body: "Read the output." },
    });
    expect(checkLessonWrite({ title: "Only a title" })).toEqual({ ok: true, value: { title: "Only a title", body: "" } });
  });

  it("rejects missing/oversize titles and bad bodies", () => {
    expect(checkLessonWrite(null).ok).toBe(false);
    expect(checkLessonWrite({ title: "   " }).ok).toBe(false);
    expect(checkLessonWrite({ title: "x".repeat(LESSON_TITLE_MAX + 1) }).ok).toBe(false);
    expect(checkLessonWrite({ title: "t", body: 42 }).ok).toBe(false);
    expect(checkLessonWrite({ title: "t", body: "b".repeat(501) }).ok).toBe(false);
  });
});

describe("checkLessonPatch", () => {
  it("accepts title, body and status", () => {
    expect(checkLessonPatch({ status: "dismissed" })).toEqual({ ok: true, value: { status: "dismissed" } });
    expect(checkLessonPatch({ title: " new ", body: "b" })).toEqual({ ok: true, value: { title: "new", body: "b" } });
  });

  it("rejects empty patches, unknown fields and bad values", () => {
    expect(checkLessonPatch({}).ok).toBe(false);
    expect(checkLessonPatch({ nope: 1 }).ok).toBe(false);
    expect(checkLessonPatch({ status: "gone" }).ok).toBe(false);
  });
});

describe("checkLessonsFile", () => {
  it("accepts a version 1 file", () => {
    expect(checkLessonsFile({ version: 1, lessons: [lesson()] }).ok).toBe(true);
  });

  it("rejects wrong versions, bad lessons and duplicate ids", () => {
    expect(checkLessonsFile({ version: 2, lessons: [] }).ok).toBe(false);
    expect(checkLessonsFile({ version: 1, lessons: [{ ...lesson(), id: "nope" }] }).ok).toBe(false);
    expect(checkLessonsFile({ version: 1, lessons: [lesson(), lesson()] }).ok).toBe(false);
    expect(checkLessonsFile({ version: 1, lessons: [lesson({ evidence: [{ graph: "g", at: "t" }, ...Array(10).fill({ graph: "g", at: "t" })] })] }).ok).toBe(false);
  });
});

describe("pruneLessons", () => {
  it("keeps everything under the cap", () => {
    const lessons = [lesson(), lesson({ id: "fedcba9876543210" })];
    expect(pruneLessons(lessons, 5)).toHaveLength(2);
  });

  it("never drops dismissed tombstones", () => {
    const dismissed = lesson({ id: "aaaaaaaaaaaaaaaa", origin: "extractor", status: "dismissed", support: 1 });
    const low = lesson({ id: "bbbbbbbbbbbbbbbb", origin: "extractor", support: 1 });
    const high = lesson({ id: "cccccccccccccccc", origin: "extractor", support: 5 });
    expect(pruneLessons([dismissed, low, high], 2).map((l) => l.id)).toEqual([dismissed.id, high.id]);
  });

  it("never drops user-authored lessons", () => {
    const mine = lesson({ id: "aaaaaaaaaaaaaaaa", origin: "user", support: 1 });
    const auto = lesson({ id: "bbbbbbbbbbbbbbbb", origin: "extractor", kind: "check-failed", support: 9 });
    expect(pruneLessons([mine, auto], 1).map((l) => l.id)).toEqual([mine.id]);
  });

  it("drops the lowest support, oldest last seen, among extractor lessons", () => {
    const low = lesson({ id: "aaaaaaaaaaaaaaaa", origin: "extractor", support: 1, lastSeenAt: "2026-02-01T00:00:00.000Z" });
    const lower = lesson({ id: "bbbbbbbbbbbbbbbb", origin: "extractor", support: 1, lastSeenAt: "2026-01-01T00:00:00.000Z" });
    const high = lesson({ id: "cccccccccccccccc", origin: "extractor", support: 2 });
    expect(pruneLessons([low, lower, high], 2).map((l) => l.id)).toEqual([low.id, high.id]);
  });
});

describe("lessonDeliverable", () => {
  it("requires support 2 for Architect interventions", () => {
    expect(lessonDeliverable(lesson({ kind: "architect-intervention", support: 1 }))).toBe(false);
    expect(lessonDeliverable(lesson({ kind: "architect-intervention", support: 2 }))).toBe(true);
    expect(lessonDeliverable(lesson({ kind: "check-failed", support: 1 }))).toBe(true);
  });

  it("never delivers dismissed lessons", () => {
    expect(lessonDeliverable(lesson({ status: "dismissed", support: 5 }))).toBe(false);
  });
});

describe("lessonCounts", () => {
  it("counts by status and kind", () => {
    expect(lessonCounts([
      lesson(), lesson({ id: "aaaaaaaaaaaaaaaa", kind: "check-failed" }), lesson({ id: "bbbbbbbbbbbbbbbb", status: "dismissed" }),
    ])).toEqual({ total: 3, active: 2, dismissed: 1, byKind: { manual: 2, "check-failed": 1 } });
  });
});
