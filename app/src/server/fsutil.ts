import { randomBytes } from "node:crypto";
import { basename, dirname } from "node:path";
import { open, readFile, rename, unlink } from "node:fs/promises";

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
