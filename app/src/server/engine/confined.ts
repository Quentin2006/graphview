// Read-only project access for the Architect, confined to the project directory.
// The node-file helpers below apply the same confinement to container nodes' clones
// and mounts; the Architect's tools above are deliberately untouched.
// Opens never follow a checked path string: every read/write goes through openConfinedFile,
// which pins each directory by fd (see confined-open.ts). resolveInside/resolveInRoots remain
// string-only helpers for callers/tests that need a path; their result must not be opened.
import { execFile } from "node:child_process";
import { readdir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { Worker } from "node:worker_threads";
import picomatch from "picomatch";
import { runSettings } from "./settings.ts";
import { sniffImage, type ImageMime } from "../uploads.ts";
import { ConfineError, openConfinedFile } from "./confined-open.ts";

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
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new ConfineError(`"${p}" does not exist`);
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

/** Read a whole already-open confined handle (up to `cap` bytes) from offset 0. */
async function readHandle(fh: FileHandle, cap: number): Promise<Buffer> {
  const st = await fh.stat();
  const size = Math.min(st.size, cap);
  const buf = Buffer.alloc(size);
  const { bytesRead } = await fh.read(buf, 0, size, 0);
  return buf.subarray(0, bytesRead);
}

/** An image file read for the model: base64 data in the shape of pi-ai's ImageContent. */
export interface ImageRead { rel: string; mimeType: ImageMime; data: string; size: number }

/** The image a project path holds (png/jpeg/webp/gif by magic bytes, max 8 MB), or null when it is not one. Confined like every read. */
export async function readImageTool(projectDir: string, p: string): Promise<ImageRead | null> {
  const { fh, rel } = await openConfinedFile([projectDir], architectSegments(p), architectOpts(p));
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
    if (!forWrite || (e as NodeJS.ErrnoException).code !== "ENOENT") throw new ConfineError(`"${p}" does not exist`);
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

export async function nodeReadFile(conversationId: number, p: string, offset?: number, limit?: number, cwd?: string): Promise<string> {
  const roots = nodeRoots.get(conversationId);
  if (!roots) throw new ConfineError("this node has no confined file roots");
  const { root, segments } = await nodeSegments(roots.readRoots, p, false, cwd);
  const { fh } = await openConfinedFile([root], segments, nodeOpts(p, false));
  let text: string;
  try {
    const st = await fh.stat();
    if (st.isDirectory()) throw new ConfineError(`"${p}" is a directory; use bash/ls to list it`);
    if (!st.isFile()) throw new ConfineError(`"${p}" is not a regular file`);
    if (await looksBinary(fh)) throw new ConfineError(`"${p}" looks like a binary file`);
    text = (await readHandle(fh, 4_000_000)).toString("utf8");
  } finally { await fh.close(); }
  const { MAX_READ_BYTES, MAX_READ_LINES } = limits();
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
  return out || "(empty file or offset past the end)\n";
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
    if (at < 0) throw new ConfineError(`oldText was not found in "${p}"`);
    if (text.indexOf(oldText, at + oldText.length) !== -1) throw new ConfineError(`oldText is not unique in "${p}"`);
    await fh.truncate(0);
    await fh.writeFile(text.slice(0, at) + newText + text.slice(at + oldText.length), "utf8");
  } finally { await fh.close(); }
  return `Edited ${p}`;
}

export type FileOrImage = { type: "text"; text: string } | { type: "image"; image: ImageRead };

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
  const { fh, rel } = await openConfinedFile([projectDir], architectSegments(p), architectOpts(p));
  let text: string;
  try {
    const st = await fh.stat();
    if (st.isDirectory()) throw new ConfineError(`"${rel}" is a directory; use list_files`);
    if (!st.isFile()) throw new ConfineError(`"${rel}" is not a regular file`);
    if (await looksBinary(fh)) throw new ConfineError(`"${rel}" looks like a binary file`);
    text = (await readHandle(fh, 4_000_000)).toString("utf8");
  } finally {
    await fh.close();
  }
  const { MAX_READ_BYTES, MAX_READ_LINES } = limits();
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
  return out || "(empty file or offset past the end)\n";
}

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: 16 * 1024 * 1024, timeout: 15_000 }, (err, stdout) => resolve(err ? null : stdout));
  });
}

/** Project files (relative, forward slashes), gitignore-aware: `git ls-files` in a repo, else a bounded walk. */
export async function listProjectFiles(projectDir: string, walkMax: number = runSettings().walkMaxFiles): Promise<{ files: string[]; truncated: boolean }> {
  const MAX_WALK = walkMax;
  const root = await realpath(projectDir);
  const out = await git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  let files: string[];
  let truncated = false;
  if (out !== null) {
    files = [...new Set(out.split("\0").filter(Boolean))].sort();
    if (files.length > MAX_WALK) { files = files.slice(0, MAX_WALK); truncated = true; }
  } else {
    files = [];
    const walk = async (dir: string): Promise<void> => {
      if (files.length >= MAX_WALK) { truncated = true; return; }
      let entries;
      try { entries = await readdir(join(root, dir), { withFileTypes: true }); } catch { return; }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const e of entries) {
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
