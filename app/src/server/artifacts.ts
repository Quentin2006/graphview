import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import { EXCLUDED_OUTPUT_NAMES } from "./engine/run.ts";

export const ARTIFACT_MAX_BYTES = 5 * 1024 * 1024;
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

const TYPES: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8", ".markdown": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".csv": "text/csv; charset=utf-8",
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp", ".ico": "image/x-icon",
  ".pdf": "application/pdf",
};

export type ArtifactOutcome =
  | { ok: true; bytes: Buffer; mime: string; filename: string }
  | { ok: false; status: 400 | 403 | 404 | 413; error: string };

/**
 * Non-Linux fallback: the pre-open realpath was inside root, and the opened descriptor must
 * still name that same inode, so a path component swapped between the check and the open is
 * rejected. Exported so the fallback is testable on every platform.
 */
export async function openedInsideFallback(root: string, real: string, opened: { dev: number; ino: number }): Promise<boolean> {
  if (!inside(root, real)) return false;
  try { const now = await stat(real); return now.dev === opened.dev && now.ino === opened.ino; }
  catch { return false; }
}

/**
 * True when the opened descriptor still resolves inside root. The path was opened with
 * O_NOFOLLOW, but an intermediate directory could have been swapped for a symlink first;
 * /proc/self/fd names the object actually opened, closing that window. Elsewhere, the
 * fallback compares the descriptor's inode with the realpath'd path.
 */
async function openedInside(root: string, fd: number, real: string, opened: { dev: number; ino: number }): Promise<boolean> {
  try { return inside(root, await realpath(`/proc/self/fd/${fd}`)); }
  catch { return openedInsideFallback(root, real, opened); }
}

/** Read a node output only when its relative path matches a declared literal or glob. */
export async function readArtifactFile(
  rootRaw: string,
  relpath: string,
  declared: readonly string[],
  matches: (pattern: string, path: string) => boolean,
): Promise<ArtifactOutcome> {
  let decoded: string;
  try { decoded = decodeURIComponent(relpath); } catch { return { ok: false, status: 400, error: "bad file path" }; }
  if (!decoded || decoded.includes("\0") || decoded.startsWith("/") || decoded.startsWith("\\"))
    return { ok: false, status: 400, error: "file path must be relative" };
  const segments = decoded.split(/[\\/]+/).filter((s) => s && s !== ".");
  if (!segments.length) return { ok: false, status: 400, error: "no file specified" };
  if (segments.includes("..")) return { ok: false, status: 403, error: "file path escapes the node output" };
  const path = segments.join("/");
  // Same notion of an output as the engine: .git/.graph/node_modules are never served.
  // Lowercased because case-insensitive filesystems resolve .GIT to .git.
  if (segments.some((s) => EXCLUDED_OUTPUT_NAMES.has(s.toLowerCase())))
    return { ok: false, status: 403, error: "file is not a declared node output" };
  if (!declared.some((pattern) => pattern === path || matches(pattern, path)))
    return { ok: false, status: 403, error: "file is not a declared node output" };
  const extension = extname(path).toLowerCase();
  // HTML and SVG are deliberately plain text, never active documents or images.
  const mime = TYPES[extension] ?? "text/plain; charset=utf-8";
  let root: string;
  try { root = await realpath(rootRaw); } catch { return { ok: false, status: 404, error: "no such file" }; }
  const full = join(root, ...segments);
  // Reject static intermediate-directory symlinks on every platform before opening.
  let real: string;
  try { real = await realpath(full); } catch { return { ok: false, status: 404, error: "no such file" }; }
  if (!inside(root, real)) return { ok: false, status: 403, error: "file path escapes the node output" };
  let handle;
  // O_NONBLOCK so a swapped-in FIFO cannot hang the open; fstat rejects anything but a regular file.
  try { handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ELOOP")
      return { ok: false, status: 403, error: "file path escapes the node output" };
    return { ok: false, status: 404, error: "no such file" };
  }
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) return { ok: false, status: 404, error: "no such file" };
    if (!(await openedInside(root, handle.fd, real, fileStat)))
      return { ok: false, status: 403, error: "file path escapes the node output" };
    if (fileStat.size > ARTIFACT_MAX_BYTES) return { ok: false, status: 413, error: `the file is too large (max ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB)` };
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      for await (const chunk of handle.createReadStream({ highWaterMark: 64 * 1024, autoClose: false })) {
        const buf = chunk as Buffer;
        total += buf.length;
        if (total > ARTIFACT_MAX_BYTES) return { ok: false, status: 413, error: `the file is too large (max ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB)` };
        chunks.push(buf);
      }
    } catch { return { ok: false, status: 404, error: "no such file" }; }
    return { ok: true, bytes: Buffer.concat(chunks, total), mime, filename: segments.at(-1)! };
  } finally { await handle.close(); }
}

export function artifactHeaders(mime: string, size: number, filename: string): Record<string, string> {
  const safeName = filename.replace(/[\r\n"\\;]/g, "_").slice(0, 180) || "output";
  const asciiName = safeName.replace(/[^\x20-\x7e]/g, "_");
  return {
    "content-type": mime,
    "content-length": String(size),
    "content-disposition": `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(safeName)}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "no-store",
  };
}
