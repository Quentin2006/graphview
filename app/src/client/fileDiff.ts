/** Pure model for a reviewable unified diff (D5): files, hunks, lines, side-by-side pairing. */

export type FileDiffStatus = "added" | "modified" | "deleted" | "renamed";

export interface DiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  oldLine: number | null;
  newLine: number | null;
  /** Index into the raw unified-diff lines, so callers (D4 inline comments) anchor regardless of view mode. */
  rawIndex: number;
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: FileDiffStatus;
  added: number;
  removed: number;
  binary: boolean;
  hunks: DiffHunk[];
  totalLines: number;
}

/** Files over this many body lines start collapsed behind a "load anyway" guard. */
export const LARGE_FILE_LINES = 500;
export const isLargeFile = (f: FileDiff): boolean => f.totalLines > LARGE_FILE_LINES;

export interface DiffLineAnchor {
  file: string;
  oldLine: number | null;
  newLine: number | null;
  rawIndex: number;
  hunk: string;
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const stripPrefix = (p: string): string => {
  const t = p.split("\t")[0].trim();
  return t.startsWith("a/") || t.startsWith("b/") ? t.slice(2) : t;
};

interface Draft extends FileDiff {
  isNew: boolean;
  isDeleted: boolean;
  isRenamed: boolean;
}

export function parseUnifiedDiff(diff: string): FileDiff[] {
  const lines = diff.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  const files: Draft[] = [];
  let cur: Draft | null = null;
  let hunk: DiffHunk | null = null;
  let oldLine = 0, newLine = 0, oldLeft = 0, newLeft = 0;

  const ensure = (): Draft => {
    if (!cur) {
      cur = { path: "", oldPath: null, status: "modified", added: 0, removed: 0, binary: false, hunks: [], totalLines: 0, isNew: false, isDeleted: false, isRenamed: false };
      files.push(cur);
    }
    return cur;
  };

  lines.forEach((l, rawIndex) => {
    const inBody = hunk !== null && (oldLeft > 0 || newLeft > 0);
    if (!inBody) {
      const git = /^diff --git a\/(.+) b\/(.+)$/.exec(l);
      const hunkM = HUNK_RE.exec(l);
      if (git) {
        cur = { path: git[2], oldPath: git[1], status: "modified", added: 0, removed: 0, binary: false, hunks: [], totalLines: 0, isNew: false, isDeleted: false, isRenamed: false };
        files.push(cur); hunk = null; oldLeft = newLeft = 0; return;
      }
      if (l.startsWith("--- ") && (l.startsWith("--- a/") || l.startsWith("--- /dev/null") || !cur?.hunks.length)) {
        const f = ensure(); const p = l.slice(4);
        if (p.startsWith("/dev/null")) f.isNew = true; else f.oldPath = stripPrefix(p);
        return;
      }
      if (l.startsWith("+++ ") && cur) {
        const p = l.slice(4);
        if (p.startsWith("/dev/null")) cur.isDeleted = true; else cur.path = stripPrefix(p);
        return;
      }
      if (cur && l.startsWith("new file")) { cur.isNew = true; return; }
      if (cur && l.startsWith("deleted file")) { cur.isDeleted = true; return; }
      if (cur && (l.startsWith("rename from ") || l.startsWith("copy from "))) { cur.isRenamed = true; cur.oldPath = l.slice(l.indexOf(" ") + 1).trim(); return; }
      if (cur && (l.startsWith("rename to ") || l.startsWith("copy to "))) { cur.isRenamed = true; cur.path = l.slice(l.indexOf(" ") + 1).trim(); return; }
      if (cur && (l.startsWith("Binary files") || l === "GIT binary patch")) { cur.binary = true; return; }
      if (cur && hunkM) {
        hunk = { header: l, lines: [] }; cur.hunks.push(hunk);
        oldLine = Number(hunkM[1]); newLine = Number(hunkM[3]);
        oldLeft = hunkM[2] === undefined ? 1 : Number(hunkM[2]);
        newLeft = hunkM[4] === undefined ? 1 : Number(hunkM[4]);
        return;
      }
      if (l.trim() === "") return;
      if (!cur) ensure();
      return;
    }
    if (!cur || !hunk) return;
    if (l.startsWith("\\")) return; // "\ No newline at end of file"
    const line: DiffLine = { kind: "ctx", text: l.slice(1), oldLine: null, newLine: null, rawIndex };
    if (l.startsWith("+")) { line.kind = "add"; line.newLine = newLine++; cur.added++; if (newLeft > 0) newLeft--; }
    else if (l.startsWith("-")) { line.kind = "del"; line.oldLine = oldLine++; cur.removed++; if (oldLeft > 0) oldLeft--; }
    else { line.oldLine = oldLine++; line.newLine = newLine++; if (oldLeft > 0) oldLeft--; if (newLeft > 0) newLeft--; }
    hunk.lines.push(line);
    cur.totalLines++;
  });

  return files.filter((f) => f.path || f.oldPath).map(({ isNew, isDeleted, isRenamed, ...f }) => ({
    ...f,
    path: isDeleted ? (f.oldPath ?? f.path) : f.path,
    status: isRenamed ? "renamed" : isNew ? "added" : isDeleted ? "deleted" : "modified",
  }));
}

export function diffTotals(files: FileDiff[]): { added: number; removed: number; files: number } {
  return {
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
    files: files.length,
  };
}

export interface SideRow { oldSide: DiffLine | null; newSide: DiffLine | null; }

/** Pair each run of deletions with the following run of additions; context lines pair with themselves. */
export function sideBySideRows(hunk: DiffHunk): SideRow[] {
  const rows: SideRow[] = [];
  const ls = hunk.lines;
  for (let i = 0; i < ls.length;) {
    if (ls[i].kind === "ctx") { rows.push({ oldSide: ls[i], newSide: ls[i] }); i++; continue; }
    const dels: DiffLine[] = [], adds: DiffLine[] = [];
    while (i < ls.length && ls[i].kind === "del") dels.push(ls[i++]);
    while (i < ls.length && ls[i].kind === "add") adds.push(ls[i++]);
    const n = Math.max(dels.length, adds.length);
    for (let k = 0; k < n; k++) rows.push({ oldSide: dels[k] ?? null, newSide: adds[k] ?? null });
  }
  return rows;
}

export interface DiffTarget { fileIndex: number; hunkIndex: number; }

export function diffTargets(files: FileDiff[]): DiffTarget[] {
  const out: DiffTarget[] = [];
  files.forEach((f, fileIndex) => f.hunks.forEach((_, hunkIndex) => out.push({ fileIndex, hunkIndex })));
  return out;
}

/** Clamped index move for keyboard navigation; from no selection, forward goes to the first target. */
export function moveTarget(current: number, delta: number, count: number): number {
  if (count <= 0) return -1;
  if (current < 0) return delta > 0 ? 0 : count - 1;
  return Math.min(count - 1, Math.max(0, current + delta));
}
