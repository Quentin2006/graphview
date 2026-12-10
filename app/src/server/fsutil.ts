import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { basename, dirname } from "node:path";
import { open, readFile, realpath, rename, unlink, type FileHandle } from "node:fs/promises";

// Directory fd paths: opening "<fd>/child" resolves child relative to the pinned directory inode.
const FD_DIR = process.platform === "linux" ? "/proc/self/fd" : "/dev/fd";

/**
 * Open `rel` beneath `root` without a realpath-then-open window. The root and every intermediate
 * directory are pinned as fds opened with O_NOFOLLOW, and the final component is opened relative
 * to the pinned parent fd, so swapping a directory for a symlink after a check cannot redirect the
 * open outside the root. `rel` is an already-resolved path (no "..", not absolute). Throws ELOOP
 * when a component is a symlink.
 */
export async function openBeneath(rootRaw: string, rel: string, flags: number, mode?: number): Promise<FileHandle> {
  const root = await realpath(rootRaw);
  const parts = rel.split(/[\\/]+/).filter((s) => s !== "" && s !== ".");
  if (parts.includes("..")) throw Object.assign(new Error(`"${rel}" escapes its root`), { code: "EINVAL" });
  if (!parts.length) return open(root, flags, mode);
  let dir: FileHandle | undefined;
  try {
    dir = await open(root, constants.O_RDONLY | constants.O_DIRECTORY);
    for (const part of parts.slice(0, -1)) {
      const next = await open(`${FD_DIR}/${dir.fd}/${part}`, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      await dir.close();
      dir = next;
    }
    return await open(`${FD_DIR}/${dir.fd}/${parts.at(-1)!}`, flags | constants.O_NOFOLLOW, mode);
  } finally {
    await dir?.close();
  }
}

export async function readJson<T>(path: string): Promise<T | null> {
  try {
    const v: unknown = JSON.parse(await readFile(path, "utf8"));
    if (typeof v !== "object" || v === null || Array.isArray(v)) throw new Error(`${basename(path)} is not a JSON object`);
    return v as T;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
}

/** Atomic write: unique temp file in the same directory, fsync, then rename. */
export async function writeAtomic(path: string, data: string) {
  const tmp = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    const fh = await open(tmp, "wx", 0o644);
    try {
      await fh.writeFile(data, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    await rename(tmp, path);
    const dh = await open(dirname(path), "r"); // make the rename itself durable
    try {
      await dh.sync();
    } finally {
      await dh.close();
    }
  } catch (e) {
    await unlink(tmp).catch(() => {});
    throw e;
  }
}

/** Key-order-independent serialization, for comparing graph parts. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}
