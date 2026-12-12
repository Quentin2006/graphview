import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";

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
  if (!declared.some((pattern) => pattern === path || matches(pattern, path)))
    return { ok: false, status: 403, error: "file is not a declared node output" };
  const extension = extname(path).toLowerCase();
  // HTML and SVG are deliberately plain text, never active documents or images.
  const mime = TYPES[extension] ?? "text/plain; charset=utf-8";
  let root: string;
  let real: string;
  try {
    root = await realpath(rootRaw);
    real = await realpath(join(root, ...segments));
  } catch { return { ok: false, status: 404, error: "no such file" }; }
  if (!inside(root, real)) return { ok: false, status: 403, error: "file path escapes the node output" };
  let fileStat;
  try { fileStat = await stat(real); } catch { return { ok: false, status: 404, error: "no such file" }; }
  if (!fileStat.isFile()) return { ok: false, status: 404, error: "no such file" };
  if (fileStat.size > ARTIFACT_MAX_BYTES) return { ok: false, status: 413, error: `the file is too large (max ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB)` };
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of createReadStream(real, { highWaterMark: 64 * 1024 })) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > ARTIFACT_MAX_BYTES) return { ok: false, status: 413, error: `the file is too large (max ${ARTIFACT_MAX_BYTES / 1024 / 1024} MB)` };
      chunks.push(buf);
    }
  } catch { return { ok: false, status: 404, error: "no such file" }; }
  return { ok: true, bytes: Buffer.concat(chunks, total), mime, filename: segments.at(-1)! };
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
