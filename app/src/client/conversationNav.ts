// Pure helpers for the conversation find bar and outline. No React and no DOM here.
import type { Block } from "./timeline.ts";

/** One jump target in the outline: a user message, by its block index. */
export interface OutlineEntry { index: number; label: string }

const firstLine = (text: string, max = 80): string => {
  const line = (text.trim().split(/\r?\n/)[0] ?? "").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/** All searchable text of one rendered block. */
export function blockText(b: Block): string {
  switch (b.kind) {
    case "user":
    case "ai":
    case "sys":
      return b.text;
    case "steps":
      return b.steps.map((s) => s.kind === "tool"
        ? [s.name, s.summary, s.command, s.path, s.output].filter(Boolean).join(" ")
        : s.text).join("\n");
    case "action":
      return [b.action.title, b.action.reasoning, b.action.details].filter(Boolean).join("\n");
    case "raised":
      return b.text;
  }
}

/** Block indexes whose text contains the query (case-insensitive). Empty query matches nothing. */
export function findMatches(blocks: readonly Block[], query: string): number[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return blocks.flatMap((b, i) => (blockText(b).toLowerCase().includes(q) ? [i] : []));
}

/** The user messages, in order, as jump targets. */
export function outlineEntries(blocks: readonly Block[]): OutlineEntry[] {
  return blocks.flatMap((b, index) => (b.kind === "user" ? [{ index, label: firstLine(b.text) }] : []));
}

/** The next match after `current` (wrapping); the first/last when there is no current one. */
export function stepMatch(matches: readonly number[], current: number, dir: 1 | -1): number {
  if (!matches.length) return -1;
  const at = matches.indexOf(current);
  if (at < 0) return dir > 0 ? matches[0]! : matches[matches.length - 1]!;
  return matches[(at + dir + matches.length) % matches.length]!;
}
