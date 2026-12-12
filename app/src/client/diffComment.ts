/** Per-line context for commenting on a unified diff line (D4). Aligned 1:1 with the raw diff lines. */
export interface DiffLineInfo {
  /** New-side path (`b/<path>` stripped); null before any file header. */
  file: string | null;
  /** 1-based line in the new file; null for removed lines and headers. */
  newLine: number | null;
  /** 1-based line in the old file; null for added lines and headers. */
  oldLine: number | null;
  /** The hunk this line belongs to (header + body), capped; "" outside a hunk. */
  hunk: string;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const MAX_HUNK_CHARS = 2000;

/** Parse a unified diff into per-line file/line/hunk context, one entry per input line. */
export function parseUnifiedDiff(diff: string): DiffLineInfo[] {
  const lines = diff.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const out: DiffLineInfo[] = [];
  let file: string | null = null;
  let oldLine: number | null = null;
  let newLine: number | null = null;
  // Lines left in the current hunk (from its @@ header); headers are only recognised outside a hunk,
  // so body lines starting with "++"/"--" (raw "+++…"/"---…") are not mistaken for file headers.
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  let hunkLines: string[] = [];
  let hunkAt: number[] = [];
  const flushHunk = () => {
    if (!hunkLines.length) return;
    const text = hunkLines.join("\n").slice(0, MAX_HUNK_CHARS);
    for (const i of hunkAt) out[i].hunk = text;
    hunkLines = [];
    hunkAt = [];
  };
  for (const l of lines) {
    const info: DiffLineInfo = { file, newLine: null, oldLine: null, hunk: "" };
    const hunk = HUNK_RE.exec(l);
    const inBody = oldLeft > 0 || newLeft > 0 || (inHunk && l.startsWith("\\"));
    if (!inBody && l.startsWith("diff --git ")) {
      flushHunk();
      const m = /^diff --git a\/(.+) b\/(.+)$/.exec(l);
      file = m ? m[2] : null;
      info.file = file;
      oldLine = newLine = null;
      oldLeft = newLeft = 0;
      inHunk = false;
    } else if (!inBody && l.startsWith("+++ ")) {
      const p = l.slice(4).trim();
      if (p !== "/dev/null") { file = p.startsWith("b/") ? p.slice(2) : p; info.file = file; }
    } else if (!inBody && hunk) {
      flushHunk();
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      oldLeft = hunk[2] === undefined ? 1 : Number(hunk[2]);
      newLeft = hunk[4] === undefined ? 1 : Number(hunk[4]);
      inHunk = true;
      hunkLines.push(l);
      hunkAt.push(out.length);
    } else if (inBody && oldLine !== null && newLine !== null) {
      if (l.startsWith("+")) { info.newLine = newLine++; if (newLeft > 0) newLeft--; }
      else if (l.startsWith("-")) { info.oldLine = oldLine++; if (oldLeft > 0) oldLeft--; }
      else if (l.startsWith("\\")) { /* "\ No newline at end of file" */ }
      else { info.oldLine = oldLine++; info.newLine = newLine++; if (oldLeft > 0) oldLeft--; if (newLeft > 0) newLeft--; }
      info.file = file;
      hunkLines.push(l);
      hunkAt.push(out.length);
    }
    out.push(info);
  }
  flushHunk();
  return out;
}
