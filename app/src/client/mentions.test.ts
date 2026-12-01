import { describe, expect, it } from "vitest";
import { filterMentions, insertMention, mentionQueryAt, splitMentions } from "./mentions.ts";
import type { SkillSummary } from "../shared/skills.ts";

const skill = (name: string, description = ""): SkillSummary => ({ name, description, default: false, scope: "global" });
const skills = [skill("review", "Review code"), skill("refactor", "Refactor code"), skill("a11y", "Accessibility"), skill("bad_name", "")];

describe("mentionQueryAt", () => {
  it("detects @ at a word start before the caret", () => {
    expect(mentionQueryAt("use @rev", 8)).toEqual({ at: 4, prefix: "rev" });
    expect(mentionQueryAt("(@a)", 3)).toEqual({ at: 1, prefix: "a" });
    expect(mentionQueryAt("@review ", 7)).toEqual({ at: 0, prefix: "review" });
  });

  it("ignores mid-word @, other caret positions and invalid prefix characters", () => {
    expect(mentionQueryAt("mail@example.com", 15)).toBeNull();
    expect(mentionQueryAt("use @rev word", 9)).toBeNull();
    expect(mentionQueryAt("@rev.foo", 8)).toBeNull();
    expect(mentionQueryAt("no mentions", 11)).toBeNull();
    expect(mentionQueryAt("@Review", 7)).toBeNull();
  });

  it("clamps the caret and supports hyphens/digits in prefixes", () => {
    expect(mentionQueryAt("@code-rev", 999)).toEqual({ at: 0, prefix: "code-rev" });
    expect(mentionQueryAt("x @a1-b", 7)).toEqual({ at: 2, prefix: "a1-b" });
  });
});

describe("filterMentions", () => {
  it("filters by prefix, prefers exact names and sorts by name", () => {
    expect(filterMentions(skills, "re").map((s) => s.name)).toEqual(["refactor", "review"]);
    expect(filterMentions(skills, "review").map((s) => s.name)).toEqual(["review"]);
    expect(filterMentions(skills, "").map((s) => s.name)).toEqual(["a11y", "refactor", "review"]);
  });

  it("drops invalid slugs and unknown prefixes", () => {
    expect(filterMentions(skills, "bad").map((s) => s.name)).toEqual([]);
    expect(filterMentions(skills, "zzz")).toEqual([]);
  });
});

describe("insertMention", () => {
  it("replaces the @prefix with a complete token and returns the caret after it", () => {
    const q = mentionQueryAt("please @rev this", 11)!;
    expect(insertMention("please @rev this", q, "review")).toEqual({ text: "please @review this", caret: 14 });
  });

  it("works at the end of a message", () => {
    const q = mentionQueryAt("use @a", 6)!;
    expect(insertMention("use @a", q, "a11y")).toEqual({ text: "use @a11y ", caret: 10 });
  });
});

describe("splitMentions", () => {
  it("splits known @name tokens into chips and keeps plain text byte-exact", () => {
    expect(splitMentions("Use @review and @refactor.", ["review", "refactor"])).toEqual([
      { text: "Use " }, { text: "@review", skill: "review" }, { text: " and " },
      { text: "@refactor", skill: "refactor" }, { text: "." },
    ]);
  });

  it("returns null when there are no known mentions and ignores unknown names", () => {
    expect(splitMentions("plain text", ["review"])).toBeNull();
    expect(splitMentions("mail@example.com", ["example"])).toBeNull();
    expect(splitMentions("@unknown", ["review"])).toBeNull();
  });
});
