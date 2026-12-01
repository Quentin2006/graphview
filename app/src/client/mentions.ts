// Pure helpers for @skill mentions in the Architect composer and for rendering sent messages.
// No DOM or React here, so they can be tested directly and reused by the UI.

import { SKILL_NAME_RE } from "../shared/skills.ts";
import type { SkillSummary } from "../shared/skills.ts";

/** The active mention at the caret: `at` is the index of `@`, `prefix` the typed part of the name. */
export interface MentionQuery { at: number; prefix: string }

/**
 * Detect an @ typed at a word start immediately before the caret. `prefix` may only contain
 * characters that a skill name can start with ([a-z0-9-]), so an invalid character closes the popup.
 * Returns null when the caret is not directly after an @mention.
 */
export function mentionQueryAt(text: string, caret: number): MentionQuery | null {
  const end = Math.max(0, Math.min(caret, text.length));
  let start = end;
  while (start > 0 && /[a-z0-9-]/.test(text[start - 1]!)) start--;
  if (start === 0 || text[start - 1] !== "@") return null;
  // "@" must itself start a word (whitespace or beginning, not part of an email or a word).
  if (start > 1 && /[A-Za-z0-9_]/.test(text[start - 2]!)) return null;
  return { at: start - 1, prefix: text.slice(start, end) };
}

/** Effective skills matching a mention prefix, sorted by name; exact matches first. */
export function filterMentions(skills: SkillSummary[], prefix: string): SkillSummary[] {
  const q = prefix.toLowerCase();
  return skills
    .filter((s) => SKILL_NAME_RE.test(s.name) && s.name.toLowerCase().startsWith(q))
    .slice()
    .sort((a, b) => {
      const ae = a.name === q ? 0 : 1;
      const be = b.name === q ? 0 : 1;
      return ae - be || a.name.localeCompare(b.name);
    });
}

/** Replace the active mention in `text` with `@name ` (one trailing space). */
export function insertMention(text: string, query: MentionQuery, name: string): { text: string; caret: number } {
  const rest = text.slice(query.at + 1 + query.prefix.length);
  // Keep one separating space, but never add a second one next to existing whitespace.
  const token = `@${name}${/^\s/.test(rest) ? "" : " "}`;
  return { text: text.slice(0, query.at) + token + rest, caret: query.at + token.length };
}

/**
 * Split a sent message into plain text and known @name tokens, for subtle chips in user bubbles.
 * Returns null when there is nothing to highlight; runs of text are kept byte-exact.
 */
export type MentionPart = { text: string; skill?: string };
export function splitMentions(text: string, known: string[]): MentionPart[] | null {
  const names = new Set(known.filter((n) => SKILL_NAME_RE.test(n)));
  const parts: MentionPart[] = [];
  const re = /(^|[^A-Za-z0-9_])@([a-z0-9][a-z0-9-]*)/g;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[2]!;
    if (!names.has(name)) continue;
    const at = m.index + m[1]!.length;
    if (at > cursor) parts.push({ text: text.slice(cursor, at) });
    parts.push({ text: `@${name}`, skill: name });
    cursor = at + 1 + name.length;
  }
  if (!parts.length) return null;
  if (cursor < text.length) parts.push({ text: text.slice(cursor) });
  return parts;
}
