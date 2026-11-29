// A small dependency-free line diff (Myers) that produces the compact `diff` the chat shows for an edit/write tool call.
import type { ArchDiff } from "../../shared/arch.ts";

/** At most this many diff lines go into one item (SSE stays small). */
export const MAX_DIFF_LINES = 400;
/** Context lines kept around each change. */
const CONTEXT = 2;
/** One diff line is cut to this many characters. */
const MAX_LINE_CHARS = 240;
/** Rough character budget of all lines of one diff. */
const MAX_DIFF_CHARS = 40_000;
/** Give up on an exact diff past this edit distance (the two texts are then shown as a full replacement). */
const MAX_EDIT_DISTANCE = 600;
/** The context line that marks skipped unchanged lines between two hunks. */
export const GAP_LINE = " …";

export type DiffOp = { op: " " | "+" | "-"; text: string };

/** Lines of a text: "a\nb\n" has two lines, "" has none. A "\r" before the newline is dropped. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines.map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
}

/** Myers' O(ND) diff of two line lists, as ops in order. Falls back to remove-all/add-all when the texts differ too much. */
export function diffLines(a: string[], b: string[]): DiffOp[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const head: DiffOp[] = a.slice(0, start).map((text) => ({ op: " ", text }));
  const tail: DiffOp[] = a.slice(endA).map((text) => ({ op: " ", text }));
  const x = a.slice(start, endA);
  const y = b.slice(start, endB);
  return [...head, ...myers(x, y), ...tail];
}

function replaceAll(x: string[], y: string[]): DiffOp[] {
  return [...x.map((text): DiffOp => ({ op: "-", text })), ...y.map((text): DiffOp => ({ op: "+", text }))];
}

function myers(x: string[], y: string[]): DiffOp[] {
  const n = x.length;
  const m = y.length;
  if (n === 0 || m === 0) return replaceAll(x, y);
  const max = Math.min(n + m, MAX_EDIT_DISTANCE);
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= max && found < 0; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let px: number;
      if (k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)) px = v[offset + k + 1]!;
      else px = v[offset + k - 1]! + 1;
      let py = px - k;
      while (px < n && py < m && x[px] === y[py]) { px++; py++; }
      v[offset + k] = px;
      if (px >= n && py >= m) { found = d; break; }
    }
  }
  if (found < 0) return replaceAll(x, y);
  // Walk back through the trace.
  const ops: DiffOp[] = [];
  let px = n;
  let py = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d]!; // the V array as it was before round d
    const k = px - py;
    const down = k === -d || (k !== d && prev[offset + k - 1]! < prev[offset + k + 1]!);
    const prevK = down ? k + 1 : k - 1;
    const prevX = prev[offset + prevK]!;
    const prevY = prevX - prevK;
    while (px > (down ? prevX : prevX + 1) && py > (down ? prevY + 1 : prevY)) {
      px--; py--;
      ops.push({ op: " ", text: x[px]! });
    }
    if (down) { py--; ops.push({ op: "+", text: y[py]! }); }
    else { px--; ops.push({ op: "-", text: x[px]! }); }
  }
  while (px > 0 && py > 0) { px--; py--; ops.push({ op: " ", text: x[px]! }); }
  return ops.reverse();
}

/** Keep the changed lines with CONTEXT lines around them; a skipped stretch of unchanged lines between hunks becomes one GAP_LINE. */
function withContext(ops: DiffOp[]): string[] {
  const keep = new Array<boolean>(ops.length).fill(false);
  ops.forEach((o, i) => {
    if (o.op === " ") return;
    for (let j = Math.max(0, i - CONTEXT); j <= Math.min(ops.length - 1, i + CONTEXT); j++) keep[j] = true;
  });
  const out: string[] = [];
  let gap = false;
  ops.forEach((o, i) => {
    if (!keep[i]) { gap = true; return; }
    if (gap && out.length > 0) out.push(GAP_LINE);
    gap = false;
    out.push(o.op + o.text);
  });
  return out;
}

const clip = (line: string): string => (line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS - 1)}…` : line);

/** Diff of one or many {oldText,newText} replacements of the file `path` (edit tool). Counts are exact even when lines are capped. */
export function editDiff(path: string, edits: ReadonlyArray<{ oldText: string; newText: string }>): ArchDiff {
  let added = 0;
  let removed = 0;
  const all: string[] = [];
  edits.forEach((edit, i) => {
    const ops = diffLines(splitLines(edit.oldText), splitLines(edit.newText));
    for (const o of ops) { if (o.op === "+") added++; else if (o.op === "-") removed++; }
    const lines = withContext(ops);
    if (lines.length === 0) return;
    if (i > 0 && all.length > 0) all.push(GAP_LINE);
    all.push(...lines);
  });
  return capped(path, added, removed, all);
}

/** Diff for a file written whole (write tool): every line is added. Past MAX_DIFF_LINES only the count is kept. */
export function writeDiff(path: string, content: string): ArchDiff {
  const lines = splitLines(content);
  if (lines.length > MAX_DIFF_LINES) return { path, added: lines.length, removed: 0, lines: [], truncated: true };
  return capped(path, lines.length, 0, lines.map((l) => `+${l}`));
}

function capped(path: string, added: number, removed: number, lines: string[]): ArchDiff {
  let truncated = false;
  const out: string[] = [];
  let chars = 0;
  for (const l of lines) {
    const c = clip(l);
    if (out.length >= MAX_DIFF_LINES || chars + c.length > MAX_DIFF_CHARS) { truncated = true; break; }
    out.push(c);
    chars += c.length;
  }
  return { path, added, removed, lines: out, ...(truncated ? { truncated } : {}) };
}
