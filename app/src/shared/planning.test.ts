import { describe, expect, it } from "vitest";
import { formatPlanningAnswers, latestOpenInterview, missingRequired, parsePlanningInterview, stripPlanningBlock } from "./planning.ts";

const block = (body: unknown) => "Quick check before I plan.\n\n```graphview-questions\n" + (typeof body === "string" ? body : JSON.stringify(body)) + "\n```";

describe("parsePlanningInterview", () => {
  it("parses labels, choices and required flags, defaulting the rest", () => {
    const parsed = parsePlanningInterview(block({
      questions: [
        { id: "stack", label: "Which stack?", choices: ["React", "Vue", "React"], required: true },
        { label: "Anything else?" },
      ],
    }));
    expect(parsed).toEqual({
      questions: [
        { id: "stack", label: "Which stack?", choices: ["React", "Vue"], required: true },
        { id: "anything-else", label: "Anything else?", choices: [], required: false },
      ],
    });
  });

  it("falls back to null (plain chat) without a block or on invalid content", () => {
    expect(parsePlanningInterview("Just prose questions?\n- One?\n- Two?")).toBeNull();
    expect(parsePlanningInterview(block("{not json"))).toBeNull();
    expect(parsePlanningInterview(block({ questions: [] }))).toBeNull();
    expect(parsePlanningInterview(block({ questions: [{ label: "  " }, 42, null] }))).toBeNull();
    expect(parsePlanningInterview(block({ nope: true }))).toBeNull();
    // Still streaming: an unclosed block is not parseable yet.
    expect(parsePlanningInterview("```graphview-questions\n{\"questions\":[{\"label\":\"Q?\"}]}")).toBeNull();
  });

  it("drops bad choices, dedupes ids and caps the question count", () => {
    const parsed = parsePlanningInterview(block({
      questions: [
        { label: "Same?", choices: ["ok", 7, "", "ok"] },
        { label: "Same?" },
        ...Array.from({ length: 15 }, (_, i) => ({ label: `Q${i}?` })),
      ],
    }));
    expect(parsed!.questions[0]).toEqual({ id: "same", label: "Same?", choices: ["ok"], required: false });
    expect(parsed!.questions[1]!.id).toBe("same-2");
    expect(parsed!.questions).toHaveLength(12);
  });
});

describe("planned answers", () => {
  const interview = parsePlanningInterview(block({
    questions: [
      { id: "stack", label: "Which stack?", choices: ["React"], required: true },
      { id: "notes", label: "Notes?" },
    ],
  }))!;

  it("reports missing required answers and formats one message", () => {
    expect(missingRequired(interview, { notes: "x" })).toEqual(["Which stack?"]);
    expect(missingRequired(interview, { stack: "  " })).toEqual(["Which stack?"]);
    expect(missingRequired(interview, { stack: "React" })).toEqual([]);
    expect(formatPlanningAnswers(interview, { stack: "React", notes: "" }))
      .toBe("Answers to your planning questions:\n- Which stack?: React");
    expect(formatPlanningAnswers(interview, { stack: "React", notes: "keep it small" }))
      .toBe("Answers to your planning questions:\n- Which stack?: React\n- Notes?: keep it small");
  });
});

describe("stripPlanningBlock / latestOpenInterview", () => {
  it("strips only a parseable block; an invalid or still-streaming block stays as plain chat", () => {
    expect(stripPlanningBlock(block({ questions: [{ label: "Q?" }] }))).toBe("Quick check before I plan.");
    const invalid = block("{not json");
    expect(stripPlanningBlock(invalid)).toBe(invalid);
    const streaming = "Hi.\n\n```graphview-questions\n{\"questions\":[";
    expect(stripPlanningBlock(streaming)).toBe(streaming);
    expect(stripPlanningBlock("plain chat")).toBe("plain chat");
  });

  it("reads and strips the last block when a message carries more than one", () => {
    const text = block({ questions: [{ id: "example", label: "Example?" }] }) + "\n\n" + block({ questions: [{ id: "real", label: "Real?" }] });
    expect(parsePlanningInterview(text)?.questions.map((q) => q.id)).toEqual(["real"]);
    const stripped = stripPlanningBlock(text);
    expect(stripped).toContain("Example?");
    expect(stripped).not.toContain("Real?");
  });

  it("finds the newest unanswered interview and stops at a user answer", () => {
    const q = block({ questions: [{ label: "Q?" }] });
    const open = [{ id: "1", kind: "user", text: "goal" }, { id: "2", kind: "ai", text: q }];
    expect(latestOpenInterview(open)?.itemId).toBe("2");
    expect(latestOpenInterview([...open, { id: "3", kind: "user", text: "answers" }])).toBeNull();
    expect(latestOpenInterview([{ id: "1", kind: "ai", text: "plain prose" }])).toBeNull();
    // A newer plain AI reply supersedes an older interview only if answered; unanswered still open.
    expect(latestOpenInterview([...open, { id: "3", kind: "ai", text: "more prose" }])?.itemId).toBe("2");
  });
});
