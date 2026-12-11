// Screenshot uploads: <projectDataDir>/uploads/<id>.<ext>, OUTSIDE the repo. Only png, jpeg, webp and gif are
// accepted, decided by the file's magic bytes (a declared content type that disagrees is ignored).
import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, open, rename, unlink } from "node:fs/promises";
import { join } from "node:path";
import { openConfinedFile } from "./engine/confined-open.ts";
import { projectDataDir } from "./engine/paths.ts";
import { runSettings } from "./engine/settings.ts";

/** Upload limit in bytes: the global run setting `uploadMaxBytes` (default 8 MB), read when used. */
export const maxUploadBytes = (): number => runSettings().uploadMaxBytes;

export type ImageMime = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

const EXT: Record<ImageMime, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };
const EXTS = Object.values(EXT);
const MIME_OF_EXT: Record<string, ImageMime> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

/** Upload ids are random uuids; this is the only form any route or path join ever accepts. */
export const UPLOAD_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export class UploadError extends Error {
  readonly status: 400 | 413 | 415;
  constructor(status: 400 | 413 | 415, message: string) {
    super(message);
    this.status = status;
  }
}

export const extensionOf = (mime: string): string => EXT[mime as ImageMime] ?? "bin";

/** The image type of `bytes` by magic number, or null when it is not a png, jpeg, webp or gif. */
export function sniffImage(bytes: Uint8Array): ImageMime | null {
  const b = bytes;
  const at = (i: number, ...vals: number[]) => vals.every((v, k) => b[i + k] === v);
  if (b.length >= 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (b.length >= 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (b.length >= 12 && at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp"; // RIFF....WEBP
  if (b.length >= 6 && at(0, 0x47, 0x49, 0x46, 0x38) && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return "image/gif"; // GIF87a / GIF89a
  return null;
}

export const uploadsDir = (projectDir: string): string => join(projectDataDir(projectDir), "uploads");

export interface SavedUpload { id: string; mime: ImageMime; bytes: number }
export interface StoredUpload { bytes: Uint8Array; mime: ImageMime; path: string }

/** Atomic write of binary data (temp file in the same directory, fsync, rename). Mode 0600 unless given. */
export async function writeBinaryAtomic(path: string, data: Uint8Array, mode = 0o600): Promise<void> {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fh = await open(tmp, "wx", mode);
    try {
      await fh.writeFile(data);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Validate by magic bytes and store. `declaredMime` is only a hint: the sniffed type always wins. Throws UploadError. */
export async function saveUpload(projectDir: string, bytes: Uint8Array, _declaredMime?: string): Promise<SavedUpload> {
  if (bytes.length === 0) throw new UploadError(400, "the upload is empty");
  const max = maxUploadBytes();
  if (bytes.length > max) throw new UploadError(413, `the image is too large (max ${max / 1024 / 1024} MB)`);
  const mime = sniffImage(bytes);
  if (!mime) throw new UploadError(415, "only png, jpeg, webp and gif images are accepted");
  const dir = uploadsDir(projectDir);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => {});
  const id = randomUUID();
  await writeBinaryAtomic(join(dir, `${id}.${extensionOf(mime)}`), bytes);
  return { id, mime, bytes: bytes.length };
}

/** The stored upload, or null when the id is malformed or unknown. The type is sniffed again from the bytes. */
export async function readUpload(projectDir: string, id: string): Promise<StoredUpload | null> {
  if (typeof id !== "string" || !UPLOAD_ID_RE.test(id)) return null;
  const dir = uploadsDir(projectDir);
  for (const ext of EXTS) {
    const path = join(dir, `${id}.${ext}`);
    try {
      // Pinned confined open: a swapped-in symlink in the uploads dir is never followed outside it.
      const { fh } = await openConfinedFile([dir], [`${id}.${ext}`]);
      try {
        const st = await fh.stat();
        if (!st.isFile() || st.size > maxUploadBytes()) continue;
        const buf = Buffer.alloc(st.size);
        let total = 0;
        while (total < st.size) {
          const { bytesRead } = await fh.read(buf, total, st.size - total, total);
          if (bytesRead === 0) break;
          total += bytesRead;
        }
        const bytes = new Uint8Array(buf.subarray(0, total));
        const mime = sniffImage(bytes);
        if (!mime || MIME_OF_EXT[ext] !== mime) continue;
        return { bytes, mime, path };
      } finally { await fh.close(); }
    } catch { /* try the next extension */ }
  }
  return null;
}

/** Whether every id is a well-formed id of an existing upload; returns the first offender. */
export async function missingUpload(projectDir: string, ids: readonly string[]): Promise<string | null> {
  for (const id of ids) if (!(await readUpload(projectDir, id))) return id;
  return null;
}

export interface Base64Image { id: string; mime: ImageMime; data: string }

/** The uploads as base64 for the model. Throws when one is missing. */
export async function loadAsBase64(projectDir: string, ids: readonly string[]): Promise<Base64Image[]> {
  const out: Base64Image[] = [];
  for (const id of ids) {
    const up = await readUpload(projectDir, id);
    if (!up) throw new UploadError(400, `unknown attachment "${id}"`);
    out.push({ id, mime: up.mime, data: Buffer.from(up.bytes).toString("base64") });
  }
  return out;
}
