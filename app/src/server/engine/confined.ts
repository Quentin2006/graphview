// Read-only project access for the Architect, confined to the project directory.
// The node-file helpers below apply the same confinement to container nodes' clones
// and mounts; the Architect's tools above are deliberately untouched.
// Opens never follow a checked path string: every read/write goes through openConfinedFile,
// which pins each directory by fd (see confined-open.ts). resolveInside/resolveInRoots remain
// string-only helpers for callers/tests that need a path; their result must not be opened.
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import picomatch from "picomatch";
import { runSettings } from "./settings.ts";
import { RUN_NUMBER_SPECS } from "../../shared/settings.ts";
import { sniffImage, type ImageMime } from "../uploads.ts";
import { ConfineError, ConfineNotFoundError, openConfinedFile } from "./confined-open.ts";

export { ConfineError };

// File-tool limits come from the global run settings, read when a tool runs.
function limits() {
  const r = runSettings();
  return {
    MAX_READ_BYTES: r.readMaxBytes, MAX_READ_LINES: r.readMaxLines, MAX_LIST: r.listMaxFiles, MAX_WALK: r.walkMaxFiles,
    MAX_MATCHES: r.searchMaxMatches, MAX_FILE_BYTES: r.searchMaxFileBytes, MAX_SEARCH_FILES: r.searchMaxFiles,
  };
}
export type SearchLimits = ReturnType<typeof limits>;
const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".venv", "__pycache__", "target", "coverage"]);

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length]!;
}

/** Score a candidate path against the wanted one (lower is closer); null when not close enough to suggest. */
function pathScore(wanted: string, cand: string): number | null {
  const w = wanted.toLowerCase(), c = cand.toLowerCase();
  if (w === c) return 0;
  if (c.startsWith(w) || w.startsWith(c)) return 1 + Math.abs(w.length - c.length) / 100;
  const sameDir = dirname(w) === dirname(c);
  const dFull = editDistance(w, c), dBase = editDistance(basename(w), basename(c));
  const dist = sameDir ? Math.min(dFull, dBase) : Math.min(dFull, dBase + 3);
  const refLen = sameDir ? Math.max(basename(w).length, basename(c).length, 3) : Math.max(w.length, c.length, 3);
  return dist <= Math.max(3, Math.ceil(refLen / 3)) ? dist + Math.abs(w.length - c.length) / 100 : null;
}

/** Nearest existing paths to `wanted` (relative, forward slashes) inside `root`, best first (max 3), with scores. */
async function suggestNearestScored(root: string, wanted: string): Promise<{ c: string; s: number }[]> {
  const want = wanted.split(sep).join("/").replace(/\/+$/, "");
  if (!want || want === ".") return [];
  let rootReal: string;
  try { rootReal = await realpath(root); } catch { return []; }
  const cands = new Set<string>();
  try { for (const f of (await listProjectFiles(rootReal)).files) cands.add(f.split(sep).join("/")); } catch { /* fall through to parent listing */ }
  const parent = dirname(want);
  try {
    // Pinned open of the parent: a symlinked parent escaping the root is never listed, and a
    // directory swapped after the check cannot redirect the listing outside.
    const segs = parent === "." ? [] : parent.split("/").filter((s) => s !== "" && s !== ".");
    const { fh } = await openConfinedFile([rootReal], segs);
    try {
      for (const e of await readdir(fdDir(fh, join(rootReal, ...segs)), { withFileTypes: true }))
        cands.add(parent === "." ? e.name : `${parent}/${e.name}`);
    } finally { await fh.close().catch(() => {}); }
  } catch { /* parent itself may be missing; project files above still cover it */ }
  const scored = [...cands]
    .map((c) => ({ c, s: pathScore(want, c) }))
    .filter((x): x is { c: string; s: number } => x.s !== null)
    .sort((a, b) => a.s - b.s || a.c.localeCompare(b.c));
  // Keep only candidates that exist now and resolve inside the root (drops deleted-but-tracked files and escaping symlinks).
  const out: { c: string; s: number }[] = [];
  for (const hit of scored) {
    if (out.length >= 3) break;
    try { if (inside(rootReal, await realpath(join(rootReal, hit.c)))) out.push(hit); } catch { /* gone now */ }
  }
  return out;
}

async function suggestNearest(root: string, wanted: string): Promise<string[]> {
  return (await suggestNearestScored(root, wanted)).map((h) => h.c);
}

async function notExistMessage(root: string, p: string, wanted = p): Promise<string> {
  const hits = await suggestNearest(root, wanted).catch(() => []);
  if (!hits.length) return `"${p}" does not exist`;
  const [best, ...rest] = hits;
  return `"${p}" does not exist. Did you mean "${best}"?${rest.length ? ` Also close: ${rest.map((h) => `"${h}"`).join(", ")}` : ""}`;
}

function fmtSize(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1024 / 1024).toFixed(1)} MiB`;
}

/** Directory to pass to readdir/lstat for an already-open handle: on Linux the pinned fd itself, else the path. */
const fdDir = (fh: FileHandle, fallback: string): string =>
  process.platform === "linux" ? `/proc/self/fd/${fh.fd}` : fallback;

/** Directory listing returned instead of an error when `read` is pointed at a directory. Names only from lstat (no symlink following). */
async function dirListing(fh: FileHandle, abs: string, rel: string): Promise<string> {
  let entries;
  const dir = fdDir(fh, abs);
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return `"${rel}" is a directory (listing unavailable)`; }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  const MAX = 100;
  const rows: string[] = [];
  for (const e of entries.slice(0, MAX)) {
    let kind = "file";
    try {
      const st = await lstat(join(dir, e.name));
      kind = st.isDirectory() ? "directory" : st.isSymbolicLink() ? "symlink" : st.isFile() ? fmtSize(st.size) : "special file";
    } catch { kind = "broken symlink"; }
    rows.push(`- ${e.name}${kind === "directory" ? "/" : ""} (${kind})`);
  }
  return `"${rel}" is a directory. Listing:\n${rows.join("\n") || "(empty directory)"}${entries.length > MAX ? `\n… and ${entries.length - MAX} more entries` : ""}`;
}

const clipLine = (s: string) => (s.length > 200 ? s.slice(0, 200) + "…" : s);
const numbered = (lines: string[], from1: number, count: number) =>
  lines.slice(from1 - 1, from1 - 1 + count).map((l, i) => `${from1 + i}\t${clipLine(l)}`).join("\n");

/** Re-anchor hint for a failed `edit`: where a whitespace-only variant lives, else the closest matching region with line numbers. */
export function editAnchorHint(text: string, oldText: string): string {
  const lines = text.split("\n");
  const oldLines = oldText.split("\n");
  // Slice before normalizing so very long lines stay cheap to compare; the hint shows exact original lines regardless.
  const norm = (s: string) => s.slice(0, 500).trim().replace(/\s+/g, " ");
  const nLines = lines.map(norm), nOld = oldLines.map(norm);
  const shown = Math.min(oldLines.length, 10);
  // Whitespace-only difference: a window matching once each line's whitespace is collapsed.
  // Compare full lines here (uncapped): the 500-char cap above could hide a real difference past char 500.
  const fullNorm = (s: string) => s.trim().replace(/\s+/g, " ");
  const fLines = lines.map(fullNorm), fOld = oldLines.map(fullNorm);
  for (let i = 0; i + oldLines.length <= lines.length; i++) {
    if (fOld.every((o, k) => o === fLines[i + k])) {
      return `the text differs only in whitespace at line ${i + 1} — retry with the exact text from there:\n${numbered(lines, i + 1, shown)}`;
    }
  }
  // Closest window: positional line matches, tie-broken by edit distance on the first line.
  // Distance is quadratic, so it runs only for windows that tie or beat the best match count,
  // on a short prefix, under a total cell budget, over a bounded prefix of the file.
  const scanMax = Math.min(lines.length, 2_000); // shortcut: gigantic files get a prefix scan, upgrade if misses reported
  const cmpLines = Math.min(oldLines.length, 50);
  let distBudget = 4_000_000;
  const firstDist = (i: number): number => {
    const a = (nOld[0] ?? "").slice(0, 120), b = (nLines[i] ?? "").slice(0, 120);
    const cost = (a.length + 1) * (b.length + 1);
    if (cost > distBudget) return Infinity;
    distBudget -= cost;
    return editDistance(a, b);
  };
  let best = 0, bestMatches = -1, bestFirstDist = Infinity;
  for (let i = 0; i + oldLines.length <= scanMax; i++) {
    let matches = 0;
    for (let k = 0; k < cmpLines; k++) if (nOld[k] === nLines[i + k]) matches++;
    if (matches < bestMatches) continue;
    const d = firstDist(i);
    if (matches > bestMatches || d < bestFirstDist) { best = i; bestMatches = matches; bestFirstDist = d; }
    if (bestMatches === cmpLines) break;
  }
  if (bestMatches <= 0 && oldLines.length > 1) {
    // No window lines up: fall back to the single most similar line to the first old line.
    let bi = 0, bd = Infinity;
    for (let i = 0; i < scanMax; i++) { const d = firstDist(i); if (d < bd) { bd = d; bi = i; if (d === 0) break; } }
    best = bi;
  }
  const end = Math.min(best + oldLines.length, lines.length);
  return `closest matching region is lines ${best + 1}-${end} — retry with the exact text from there:\n${numbered(lines, best + 1, shown)}`;
}

/**
 * Resolve a user-supplied relative path to a real path inside the project. Rejects absolute paths, `..` segments,
 * NUL bytes, and anything whose real location (symlinks resolved) is outside the project.
 */
export async function resolveInside(projectDir: string, p: string): Promise<{ abs: string; rel: string }> {
  if (typeof p !== "string" || p === "" || p.includes("\0")) throw new ConfineError("path must be a non-empty string");
  if (isAbsolute(p) || p.startsWith("~") || /^[A-Za-z]:/.test(p) || p.startsWith("\\")) throw new ConfineError(`"${p}" is an absolute path; use a path relative to the project`);
  if (p.split(/[\\/]/).includes("..")) throw new ConfineError(`"${p}" contains ".."; paths must stay inside the project`);
  const root = await realpath(projectDir);
  const abs = join(root, p);
  let real: string;
  try {
    real = await realpath(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ConfineError(await notExistMessage(root, p));
    throw new ConfineError(`cannot access "${p}"`);
  }
  if (!inside(root, real)) throw new ConfineError(`"${p}" resolves outside the project (symlink); refused`);
  return { abs: real, rel: relative(root, real) || "." };
}

async function looksBinary(fh: FileHandle): Promise<boolean> {
  const buf = Buffer.alloc(4096);
  const { bytesRead } = await fh.read(buf, 0, 4096, 0);
  return buf.subarray(0, bytesRead).includes(0);
}

/** Lexical validation + segments for an Architect (project-relative) path; same refusals as resolveInside. */
function architectSegments(p: string): string[] {
  if (typeof p !== "string" || p === "" || p.includes("\0")) throw new ConfineError("path must be a non-empty string");
  if (isAbsolute(p) || p.startsWith("~") || /^[A-Za-z]:/.test(p) || p.startsWith("\\")) throw new ConfineError(`"${p}" is an absolute path; use a path relative to the project`);
  if (p.split(/[\\/]/).includes("..")) throw new ConfineError(`"${p}" contains ".."; paths must stay inside the project`);
  return p.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
}

const architectOpts = (p: string) => ({
  escapeMessage: `"${p}" resolves outside the project (symlink); refused`,
  missingMessage: `"${p}" does not exist`,
});

/** Open an Architect path; a missing path keeps main's nearest-match suggestion in the message. */
async function openArchitect(projectDir: string, p: string) {
  try {
    return await openConfinedFile([projectDir], architectSegments(p), architectOpts(p));
  } catch (e) {
    if (e instanceof ConfineNotFoundError) throw new ConfineError(await notExistMessage(projectDir, p));
    throw e;
  }
}

/** Read a whole already-open confined handle (up to `cap` bytes) from offset 0. */
async function readHandle(fh: FileHandle, cap: number): Promise<Buffer> {
  const st = await fh.stat();
  const size = Math.min(st.size, cap);
  const buf = Buffer.alloc(size);
  let total = 0;
  while (total < size) {
    const { bytesRead } = await fh.read(buf, total, size - total, total);
    if (bytesRead === 0) break;
    total += bytesRead;
  }
  return buf.subarray(0, total);
}

/** An image file read for the model: base64 data in the shape of pi-ai's ImageContent. */
export interface ImageRead { rel: string; mimeType: ImageMime; data: string; size: number }

/** The image an already-open confined handle holds (png/jpeg/webp/gif by magic bytes, max 8 MB), or null when it is not one. Takes ownership of the handle. */
async function imageFromHandle(fh: FileHandle, rel: string): Promise<ImageRead | null> {
  try {
    const st = await fh.stat();
    if (!st.isFile()) return null;
    const head = Buffer.alloc(16);
    const { bytesRead } = await fh.read(head, 0, 16, 0);
    const MAX_UPLOAD_BYTES = runSettings().uploadMaxBytes;
    const mimeType = sniffImage(head.subarray(0, bytesRead));
    if (!mimeType) return null;
    if (st.size > MAX_UPLOAD_BYTES) {
      throw new ConfineError(`"${rel}" is an image of ${(st.size / 1024 / 1024).toFixed(1)} MB, larger than the ${MAX_UPLOAD_BYTES / 1024 / 1024} MB limit`);
    }
    const buf = await readHandle(fh, st.size);
    return { rel, mimeType, data: buf.toString("base64"), size: buf.length };
  } finally {
    await fh.close();
  }
}

/** The image a project path holds (png/jpeg/webp/gif by magic bytes, max 8 MB), or null when it is not one. Confined like every read. */
export async function readImageTool(projectDir: string, p: string): Promise<ImageRead | null> {
  const { fh, rel } = await openArchitect(projectDir, p);
  return imageFromHandle(fh, rel);
}

/**
 * Confinement roots for a node's file tools. `readRoots` includes all declared mounts (ro and rw);
 * `writeRoots` only the lane clone and rw mounts. Every path is realpath-checked before use.
 */
export interface NodeFileRoots {
  readRoots: string[];
  writeRoots: string[];
}

/** A per-lane root map: conversation id → roots. Set by the run engine when a node starts. */
const nodeRoots = new Map<number, NodeFileRoots>();
export function setNodeFileRoots(conversationId: number, roots: NodeFileRoots | undefined): void {
  if (roots) nodeRoots.set(conversationId, roots); else nodeRoots.delete(conversationId);
}
export function getNodeFileRoots(conversationId: number): NodeFileRoots | undefined { return nodeRoots.get(conversationId); }

/** Resolve a node path against its allowed roots (realpath, no symlink escape). */
export async function resolveInRoots(roots: readonly string[], p: string, forWrite = false, cwd?: string): Promise<string> {
  if (typeof p !== "string" || p === "" || p.includes("\0")) throw new ConfineError("path must be a non-empty string");
  if (p.split(/[\\/]/).includes("..")) throw new ConfineError(`"${p}" contains ".."; paths must stay inside your workspace`);
  const target = isAbsolute(p) ? p : resolve(cwd ?? roots[0] ?? ".", p);
  // For writes the final component may not exist yet: resolve its parent instead.
  let real: string;
  try {
    real = await realpath(target);
  } catch (e) {
    if (!forWrite || (e as NodeJS.ErrnoException).code !== "ENOENT") {
      // Suggest the nearest existing path across all roots: a root containing the target wins,
      // otherwise the best score wins (not the first root with any suggestion).
      let msg = `"${p}" does not exist`;
      let best: { c: string; s: number; contains: boolean } | undefined;
      for (const rootRaw of roots) {
        const root = await realpath(rootRaw).catch(() => undefined);
        if (!root) continue;
        const contains = inside(root, target);
        const relToRoot = contains ? relative(root, target) : basename(target);
        const hits = await suggestNearestScored(root, relToRoot).catch(() => []);
        if (!hits.length) continue;
        const cand = { ...hits[0]!, contains };
        if (!best || (cand.contains && !best.contains) || (cand.contains === best.contains && cand.s < best.s)) best = cand;
      }
      if (best) msg = `"${p}" does not exist. Did you mean "${best.c}"?`;
      throw new ConfineError(msg);
    }
    // The final path (or several parents) may not exist yet: realpath the nearest existing ancestor.
    const missing: string[] = [];
    let ancestor = dirname(target);
    for (;;) {
      try { ancestor = await realpath(ancestor); break; }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw new ConfineError(`"${p}" is outside your workspace`);
        const up = dirname(ancestor);
        if (up === ancestor) throw new ConfineError(`"${p}" is outside your workspace`);
        missing.unshift(ancestor.slice(up.length + 1));
        ancestor = up;
      }
    }
    real = join(ancestor, ...missing, p.split(/[\\/]/).at(-1)!);
    // A dangling symlink in the not-yet-existing tail makes realpath fail with ENOENT just like a
    // missing file, but a later write would follow it outside the roots. Refuse any symlink there
    // (lstat, unlike realpath, sees a dangling link).
    let tail = ancestor;
    for (const seg of [...missing, p.split(/[\\/]/).at(-1)!]) {
      tail = join(tail, seg);
      const st = await lstat(tail).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT" || e.code === "ENOTDIR") return undefined;
        throw new ConfineError(`"${p}" is outside your workspace and writable mounts`);
      });
      if (st?.isSymbolicLink()) throw new ConfineError(`"${p}" is a symlink; refused`);
    }
  }
  for (const rootRaw of roots) {
    const root = await realpath(rootRaw).catch(() => undefined);
    if (root && inside(root, real)) return real;
  }
  throw new ConfineError(forWrite
    ? `"${p}" is outside your workspace and writable mounts`
    : `"${p}" is outside your workspace and declared mounts`);
}

/**
 * Which root holds a node path, as segments beneath it. resolveInRoots only picks the root and
 * names; the actual open re-walks those names from the pinned root fd, so a swap after this
 * check is caught by the walk, never followed.
 */
async function nodeSegments(roots: readonly string[], p: string, forWrite: boolean, cwd?: string): Promise<{ root: string; segments: string[] }> {
  const real = await resolveInRoots(roots, p, forWrite, cwd);
  for (const rootRaw of roots) {
    const root = await realpath(rootRaw).catch(() => undefined);
    if (root && inside(root, real)) return { root: rootRaw, segments: relative(root, real) ? relative(root, real).split(sep) : [] };
  }
  throw new ConfineError(forWrite ? `"${p}" is outside your workspace and writable mounts` : `"${p}" is outside your workspace and declared mounts`);
}

const nodeOpts = (p: string, forWrite: boolean) => ({
  escapeMessage: forWrite ? `"${p}" is outside your workspace and writable mounts` : `"${p}" is outside your workspace and declared mounts`,
  missingMessage: `"${p}" does not exist`,
});

/** One text read from an already-open pinned handle: at most the spec-max read window from the start of the file, then the configured output budget and line slice. */
async function readTextWindow(fh: FileHandle, fileSize: number, offset?: number, limit?: number): Promise<string> {
  const { MAX_READ_BYTES, MAX_READ_LINES } = limits();
  // The window must cover the whole configured output budget (a smaller hard cap makes any readMaxBytes
  // above it silently unreachable) yet stay at the spec max when readMaxBytes is small, so an offset slice
  // of a file larger than one call's output still lands in-window.
  const buf = await readHandle(fh, Math.min(fileSize, RUN_NUMBER_SPECS.readMaxBytes.max));
  const bytesRead = buf.length;
  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const start = Math.max(1, Math.floor(offset ?? 1));
  const max = Math.min(MAX_READ_LINES, Math.max(1, Math.floor(limit ?? MAX_READ_LINES)));
  let out = "";
  let n = 0;
  for (let i = start - 1; i < lines.length && n < max; i++, n++) {
    const next = `${i + 1}\t${lines[i]}\n`;
    if (out.length + next.length > MAX_READ_BYTES) { out += `… output cut at ${MAX_READ_BYTES} bytes; continue with offset=${i + 1}\n`; return out; }
    out += next;
  }
  if (start - 1 + n < lines.length) out += `… ${lines.length - (start - 1 + n)} more lines; continue with offset=${start + n}\n`;
  // The window ended before the file did: the split above cannot see the rest, so say so instead of
  // returning a silently incomplete file the caller cannot continue from.
  else if (bytesRead < fileSize) out += n
    ? `… read truncated at ${bytesRead} of ${fileSize} bytes; continue with offset=${start + n}\n`
    : `… read truncated at ${bytesRead} of ${fileSize} bytes; the requested offset is past the read window\n`;
  return out || "(empty file or offset past the end)\n";
}

export async function nodeReadFile(conversationId: number, p: string, offset?: number, limit?: number, cwd?: string): Promise<string> {
  const roots = nodeRoots.get(conversationId);
  if (!roots) throw new ConfineError("this node has no confined file roots");
  const { root, segments } = await nodeSegments(roots.readRoots, p, false, cwd);
  const { fh } = await openConfinedFile([root], segments, nodeOpts(p, false));
  try {
    const st = await fh.stat();
    if (st.isDirectory()) return await dirListing(fh, join(root, ...segments), p);
    if (!st.isFile()) throw new ConfineError(`"${p}" is not a regular file`);
    if (await looksBinary(fh)) throw new ConfineError(`"${p}" looks like a binary file`);
    return await readTextWindow(fh, st.size, offset, limit);
  } finally { await fh.close(); }
}

// Write through an O_NOFOLLOW fd: that makes the final-component check atomic with open.
// Intermediate components are re-resolved after mkdir in nodeWriteFile (and before the write in
// nodeEditFile), which narrows — but without openat cannot atomically close — the window in
// which an intermediate dir swapped for a symlink could redirect the write.
export async function writeNoFollow(abs: string, content: string, p: string): Promise<void> {
  let fh;
  try {
    fh = await open(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o666);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") throw new ConfineError(`"${p}" is a symlink; refused`);
    throw e;
  }
  try { await fh.writeFile(content, "utf8"); } finally { await fh.close(); }
}

export async function nodeWriteFile(conversationId: number, p: string, content: string, cwd?: string): Promise<string> {
  const roots = nodeRoots.get(conversationId);
  if (!roots) throw new ConfineError("this node has no confined file roots");
  const { root, segments } = await nodeSegments(roots.writeRoots, p, true, cwd);
  if (!segments.length) throw new ConfineError(`"${p}" is outside your workspace and writable mounts`);
  const { fh } = await openConfinedFile([root], segments, { ...nodeOpts(p, true), mode: "write", createDirs: true });
  try { await fh.writeFile(content, "utf8"); } finally { await fh.close(); }
  return `Wrote ${p}`;
}

export async function nodeEditFile(conversationId: number, p: string, oldText: string, newText: string, cwd?: string): Promise<string> {
  const roots = nodeRoots.get(conversationId);
  if (!roots) throw new ConfineError("this node has no confined file roots");
  const { root, segments } = await nodeSegments(roots.writeRoots, p, true, cwd);
  if (!oldText) throw new ConfineError("oldText must not be empty");
  // Read-modify-write through one pinned handle: the file checked is the file rewritten.
  const { fh } = await openConfinedFile([root], segments, { ...nodeOpts(p, true), mode: "modify" });
  try {
    const text = (await readHandle(fh, Number.MAX_SAFE_INTEGER)).toString("utf8");
    const at = text.indexOf(oldText);
    if (at < 0) throw new ConfineError(`oldText was not found in "${p}". Hint: ${editAnchorHint(text, oldText)}`);
    const second = text.indexOf(oldText, at + oldText.length);
    if (second !== -1) {
      const lineOf = (idx: number) => text.slice(0, idx).split("\n").length;
      throw new ConfineError(`oldText is not unique in "${p}"; it occurs at lines ${lineOf(at)} and ${lineOf(second)} (add surrounding context to disambiguate)`);
    }
    await fh.truncate(0);
    await fh.writeFile(text.slice(0, at) + newText + text.slice(at + oldText.length), "utf8");
  } finally { await fh.close(); }
  return `Edited ${p}`;
}

export type FileOrImage = { type: "text"; text: string } | { type: "image"; image: ImageRead };

/**
 * The node `read` tool's body: like readFileOrImage, but the path is confined to the node's read roots
 * (lane clone plus mounts) instead of the project. A non-image falls back to nodeReadFile's text rules.
 */
export async function nodeReadFileOrImage(
  conversationId: number, p: string, offset: number | undefined, limit: number | undefined,
  vision: { canSee: true } | { canSee: false; model: string }, cwd?: string,
): Promise<FileOrImage> {
  const roots = nodeRoots.get(conversationId);
  if (!roots) throw new ConfineError("this node has no confined file roots");
  const { root, segments } = await nodeSegments(roots.readRoots, p, false, cwd);
  const abs = join(root, ...segments);
  const { fh } = await openConfinedFile([root], segments, nodeOpts(p, false));
  const image = await imageFromHandle(fh, relative(cwd ?? roots.readRoots[0] ?? ".", abs) || p);
  if (image) {
    if (!vision.canSee) return { type: "text", text: `${image.rel} is an image but the model ${vision.model} cannot read images` };
    return { type: "image", image };
  }
  return { type: "text", text: await nodeReadFile(conversationId, p, offset, limit, cwd) };
}

/**
 * The `read` tool's body: an image file comes back as an image when the model can see images (`vision`), as a plain
 * explanation when it cannot; anything else is read as text (binary files are refused as before).
 * `vision.model` names the model in the message when it cannot.
 */
export async function readFileOrImage(
  projectDir: string, p: string, offset: number | undefined, limit: number | undefined,
  vision: { canSee: true } | { canSee: false; model: string },
): Promise<FileOrImage> {
  const image = await readImageTool(projectDir, p);
  if (!image) return { type: "text", text: await readFileTool(projectDir, p, offset, limit) };
  if (!vision.canSee) return { type: "text", text: `${image.rel} is an image but the model ${vision.model} cannot read images` };
  return { type: "image", image };
}

export async function readFileTool(projectDir: string, p: string, offset?: number, limit?: number): Promise<string> {
  const { fh, rel } = await openArchitect(projectDir, p);
  try {
    const st = await fh.stat();
    if (st.isDirectory()) return await dirListing(fh, join(projectDir, rel), rel);
    if (!st.isFile()) throw new ConfineError(`"${rel}" is not a regular file`);
    if (await looksBinary(fh)) throw new ConfineError(`"${rel}" looks like a binary file`);
    return await readTextWindow(fh, st.size, offset, limit);
  } finally {
    await fh.close();
  }
}

function git(cwd: string, args: string[], timeoutMs = 15_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: Math.max(1, timeoutMs) }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/**
 * Project files (relative, forward slashes), gitignore-aware: `git ls-files` in a repo, else a bounded walk.
 * `opts.timeoutMs` bounds the whole listing (git and walk included): on expiry it returns what it has with
 * `truncated: true`.
 */
export async function listProjectFiles(
  projectDir: string,
  walkMax: number = runSettings().walkMaxFiles,
  opts: { timeoutMs?: number } = {},
): Promise<{ files: string[]; truncated: boolean }> {
  const MAX_WALK = walkMax;
  const deadline = opts.timeoutMs === undefined ? undefined : Date.now() + opts.timeoutMs;
  const expired = () => deadline !== undefined && Date.now() >= deadline;
  const root = await realpath(projectDir);
  const out = expired() ? null : await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], opts.timeoutMs ?? 15_000);
  let files: string[];
  let truncated = false;
  if (out !== null) {
    files = [...new Set(out.split("\0").filter(Boolean))].sort();
    if (files.length > MAX_WALK) { files = files.slice(0, MAX_WALK); truncated = true; }
  } else {
    files = [];
    const walk = async (dir: string): Promise<void> => {
      if (expired() || files.length >= MAX_WALK) { truncated = true; return; }
      // Pinned open per directory: a subdir swapped for an outside symlink is never walked into.
      let fh;
      try { ({ fh } = await openConfinedFile([root], dir ? dir.split("/") : [])); } catch { return; }
      let entries;
      try { entries = await readdir(fdDir(fh, join(root, dir)), { withFileTypes: true }); }
      catch { return; }
      finally { await fh.close().catch(() => {}); }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
        if (expired()) { truncated = true; return; }
        const rel = dir ? `${dir}/${e.name}` : e.name;
        if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) await walk(rel); }
        else if (e.isFile()) { if (files.length < MAX_WALK) files.push(rel); else truncated = true; }
        // symlinks are never followed or listed
      }
    };
    await walk("");
  }
  return { files, truncated };
}

/** Drop entries whose real location is outside the project (symlinked files). Cheap: lstat-free realpath per file. */
async function confineList(root: string, files: string[]): Promise<string[]> {
  const real = await realpath(root);
  const keep: string[] = [];
  for (const f of files) {
    try {
      if (inside(real, await realpath(join(real, f)))) keep.push(f);
    } catch { /* deleted but still tracked */ }
  }
  return keep;
}

export async function listFilesTool(projectDir: string, glob?: string): Promise<string> {
  if (glob !== undefined && (isAbsolute(glob) || glob.split(/[\\/]/).includes(".."))) throw new ConfineError("glob must be relative and contain no \"..\"");
  const { files, truncated } = await listProjectFiles(projectDir);
  const match = glob ? picomatch(glob, { dot: true }) : () => true;
  const hit = files.filter((f) => match(f));
  const { MAX_LIST } = limits();
  const shown = (await confineList(projectDir, hit.slice(0, MAX_LIST)));
  let out = shown.join("\n");
  if (!out) out = "(no files match)";
  if (hit.length > MAX_LIST || truncated) out += `\n… showing ${shown.length} of ${hit.length}${truncated ? "+" : ""} files; narrow the glob`;
  return out;
}

export async function searchTool(projectDir: string, pattern: string, opts: { regex?: boolean; glob?: string; ignoreCase?: boolean } = {}): Promise<string> {
  if (typeof pattern !== "string" || pattern === "") throw new ConfineError("pattern must be a non-empty string");
  if (pattern.length > 500) throw new ConfineError("pattern too long");
  // The pattern is untrusted: a catastrophic regex would hang the event loop, so the search runs in a worker
  // that is killed at the timeout instead.
  const w = new Worker(new URL("search-worker.ts", import.meta.url));
  const result = new Promise<string>((resolve, reject) => {
    w.on("message", (m: { ok: boolean; out?: string; error?: string; confine?: boolean }) => {
      if (m.ok) resolve(m.out!);
      else reject(m.confine ? new ConfineError(m.error) : new Error(m.error ?? "search failed"));
    });
    w.on("error", (e) => reject(e));
    w.on("exit", (code) => { if (code !== 0) reject(new ConfineError("search worker failed")); });
  });
  result.catch(() => {}); // the timeout may reject first; don't leave this dangling
  w.postMessage({ projectDir, pattern, opts, limits: limits() });
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      result,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new ConfineError("search timed out (2 s) — narrow the glob or simplify the pattern")), 2000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
    await w.terminate();
  }
}

/** The search body, run inside the worker thread (see searchTool). */
export async function searchFiles(projectDir: string, pattern: string, opts: { regex?: boolean; glob?: string; ignoreCase?: boolean } = {}, lim: SearchLimits = limits()): Promise<string> {
  const { MAX_WALK, MAX_MATCHES, MAX_FILE_BYTES, MAX_SEARCH_FILES } = lim;
  if (!pattern) throw new ConfineError("pattern must not be empty");
  if (pattern.length > 500) throw new ConfineError("pattern too long");
  if (opts.glob !== undefined && (isAbsolute(opts.glob) || opts.glob.split(/[\\/]/).includes(".."))) throw new ConfineError("glob must be relative and contain no \"..\"");
  let re: RegExp;
  try {
    const src = opts.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    re = new RegExp(src, opts.ignoreCase ? "i" : "");
  } catch (e) {
    throw new ConfineError(`invalid regular expression: ${(e as Error).message}`);
  }
  const root = await realpath(projectDir);
  const { files } = await listProjectFiles(root, MAX_WALK);
  const match = opts.glob ? picomatch(opts.glob, { dot: true }) : () => true;
  const matches: string[] = [];
  let scanned = 0;
  for (const f of files) {
    if (!match(f)) continue;
    if (++scanned > MAX_SEARCH_FILES) { matches.push(`… stopped after ${MAX_SEARCH_FILES} files; narrow with glob`); break; }
    let fh: FileHandle;
    try {
      ({ fh } = await openConfinedFile([root], f.split(/[\\/]+/).filter((s) => s !== "" && s !== ".")));
    } catch { continue; }
    let text: string;
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.size > MAX_FILE_BYTES) continue;
      if (await looksBinary(fh).catch(() => true)) continue;
      text = (await readHandle(fh, MAX_FILE_BYTES)).toString("utf8");
    } finally { await fh.close(); }
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (re.test(line)) {
        matches.push(`${f}:${i + 1}: ${line.length > 300 ? line.slice(0, 300) + "…" : line}`);
        if (matches.length >= MAX_MATCHES) return matches.join("\n") + `\n… stopped at ${MAX_MATCHES} matches`;
      }
    }
  }
  return matches.length ? matches.join("\n") : "(no matches)";
}
