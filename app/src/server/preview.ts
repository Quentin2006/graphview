// Embedded HTML preview files: read-only serving of a node's output files (entry page + its assets)
// from the node's lane workspace (or the project dir for host nodes), confined per request.
// Security: realpath + prefix check against the roots (no traversal, no symlink escape), an
// extension allowlist, a 2 MB per-file cap, and strict response headers (see previewHeaders).
import { constants } from "node:fs";
import { realpath } from "node:fs/promises";
import { extname, join, relative, sep } from "node:path";
import { openBeneath } from "./fsutil.ts";

/** Per-file size cap for preview files (2 MB), mirroring the uploads limit precedent. */
export const PREVIEW_MAX_BYTES = 2 * 1024 * 1024;

/**
 * CSP for every served preview file. default-src 'none' + connect-src 'none' deny everything not
 * listed; 'self' on the resource directives covers ONLY files this route/confined roots serve
 * (relative css/js/img/font assets of the entry page), still under nosniff + the extension allowlist.
 * Deviation note: 'self' added to script/style/img (scout spec had data:/blob: only there), without
 * which linked assets cannot load at all; font-src also needs 'self' for woff files.
 * `sandbox allow-scripts` (no allow-same-origin) + `form-action 'none'`: the iframe sandbox keeps the
 * preview in an opaque origin, and the CSP sandbox keeps it that way when the same URL is opened
 * top-level (the preview's ↗ new-tab button), where the iframe attribute no longer applies — no
 * same-origin storage/DOM access and no form submissions either way. X-Frame-Options is deliberately
 * absent: embedding in the app's sandboxed iframe is the feature.
 */
export const PREVIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline' 'self'; style-src 'unsafe-inline' 'self'; " +
  "img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; form-action 'none'; sandbox allow-scripts";

/** Extension (lowercase, with dot) -> Content-Type. Everything else is refused. */
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
};

/**
 * Asset extensions (css/js/img/font): files a preview entry page loads RELATIVELY, so the browser
 * requests them without the entry's `?node=` query. Everything else served (.html/.htm/.json/.txt/.md
 * entry-type files, and unknown extensions readPreviewFile refuses anyway) is NOT an asset: those
 * require `?node=` or a host-node match in the route's root resolution (app.ts).
 */
const ASSET_EXTENSIONS = new Set([
  ".css", ".js", ".mjs",
  ".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico",
  ".woff", ".woff2", ".ttf",
]);

/** True when `relpath` (still URL-encoded, as in readPreviewFile) names an asset-extension file. */
export function isPreviewAsset(relpath: string): boolean {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relpath);
  } catch {
    return false;
  }
  const segments = decoded.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  const last = segments[segments.length - 1];
  return last !== undefined && ASSET_EXTENSIONS.has(extname(last).toLowerCase());
}

export type PreviewOutcome =
  | { ok: true; bytes: Buffer; mime: string }
  | { ok: false; status: 400 | 403 | 404 | 413; error: string };

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

/** Headers for ALL served preview files: strict CSP, nosniff, never cached. */
export function previewHeaders(mime: string, size: number): Record<string, string> {
  return {
    "content-type": mime,
    "content-length": String(size),
    "content-security-policy": PREVIEW_CSP,
    "x-content-type-options": "nosniff",
    "cache-control": "no-store",
  };
}

/**
 * Resolve `relpath` (the still-encoded URL suffix after files/) under one of `roots`, in order.
 * Decodes % encoding first (so %2f / %2e%2e become separators / ".." and are rejected), then per
 * root: realpath the root and the joined candidate and require the candidate inside the root.
 * A confinement escape in every root is 403; a file found only via an escaping symlink is 403,
 * never served. Missing everywhere is 404; over the size cap is 413.
 */
export async function readPreviewFile(roots: readonly string[], relpath: string): Promise<PreviewOutcome> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(relpath);
  } catch {
    return { ok: false, status: 400, error: "bad file path" };
  }
  if (decoded.includes("\0")) return { ok: false, status: 400, error: "bad file path" };
  if (decoded.startsWith("/") || decoded.startsWith("\\")) return { ok: false, status: 400, error: "file path must be relative" };
  const segments = decoded.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  if (!segments.length) return { ok: false, status: 400, error: "no file specified" };
  if (segments.includes("..")) return { ok: false, status: 403, error: "file path escapes the preview folder" };

  const mime = MIME[extname(segments[segments.length - 1]!).toLowerCase()];
  if (!mime) return { ok: false, status: 403, error: "files of this type are not served in the preview" };

  let escaped = false;
  for (const rootRaw of roots) {
    let root: string;
    try {
      root = await realpath(rootRaw);
    } catch {
      continue; // a deleted lane/project root simply has no files
    }
    const candidate = join(root, ...segments);
    let real: string;
    try {
      real = await realpath(candidate);
    } catch {
      continue; // not in this root; try the next
    }
    if (!inside(root, real)) {
      escaped = true; // exists, but only outside the root (symlink escape): never serve
      continue;
    }
    let fh;
    try {
      // Open through pinned directory fds: a component swapped for a symlink after the realpath
      // check above fails closed instead of serving a file outside the root.
      fh = await openBeneath(root, relative(root, real), constants.O_RDONLY);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ELOOP") escaped = true;
      continue;
    }
    try {
      const st = await fh.stat();
      if (!st.isFile()) continue;
      if (st.size > PREVIEW_MAX_BYTES) {
        return { ok: false, status: 413, error: `the file is too large (max ${PREVIEW_MAX_BYTES / 1024 / 1024} MB)` };
      }
      // Read with a hard byte cap: a file that grows after stat (or whose size lies) is aborted with
      // 413 as soon as the cap is exceeded, so the bytes held here never exceed the cap plus the
      // chunk being checked.
      const chunks: Buffer[] = [];
      let total = 0;
      let over = false;
      const buf = Buffer.alloc(64 * 1024);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, total);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > PREVIEW_MAX_BYTES) { over = true; break; }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      if (over) {
        return { ok: false, status: 413, error: `the file is too large (max ${PREVIEW_MAX_BYTES / 1024 / 1024} MB)` };
      }
      return { ok: true, bytes: Buffer.concat(chunks, total), mime };
    } catch {
      continue;
    } finally {
      await fh.close();
    }
  }
  return escaped
    ? { ok: false, status: 403, error: "file path escapes the preview folder" }
    : { ok: false, status: 404, error: "no such file" };
}
