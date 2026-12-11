// Open paths beneath a directory without following symlinks in any component.
//
// Linux: /proc/self/fd/<dirfd>/<name> is equivalent to openat(dirfd, name). Walking the components
// from an already-open directory fd therefore cannot be redirected by swapping a checked directory
// for a symlink: the fd keeps pointing at the original directory inode. Off Linux Node exposes no
// openat, so the fallback keeps a realpath check and O_NOFOLLOW on the final component only.
import { constants } from "node:fs";
import { mkdir, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

const FD_DIR = "/proc/self/fd";
const DIR_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY;

const parts = (p: string) => p.split(sep).filter((s) => s !== "" && s !== ".");
const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);

/** Open `rel` under `root`, never following a symlink in any component. `root` itself is trusted. */
export async function openBeneath(root: string, rel: string, flags: number, mode?: number): Promise<FileHandle> {
  const segs = parts(rel);
  if (process.platform !== "linux") {
    // shortcut: no openat emulation off Linux; upgrade if a non-Linux deployment needs the same guarantee
    const real = await realpath(join(root, ...segs));
    if (!inside(await realpath(root), real)) throw Object.assign(new Error("path resolves outside the root"), { code: "EXDEV" });
    return open(real, flags | constants.O_NOFOLLOW, mode);
  }
  let dir = await open(root, DIR_FLAGS);
  try {
    for (const seg of segs.slice(0, -1)) {
      const next = await open(`${FD_DIR}/${dir.fd}/${seg}`, DIR_FLAGS | constants.O_NOFOLLOW);
      await dir.close();
      dir = next;
    }
    const last = segs.at(-1);
    return last === undefined
      ? await open(`${FD_DIR}/${dir.fd}`, flags, mode)
      : await open(`${FD_DIR}/${dir.fd}/${last}`, flags | constants.O_NOFOLLOW, mode);
  } finally {
    await dir.close().catch(() => {});
  }
}

/** Like openBeneath for writing: create missing parents relative to the opened directory fds. */
export async function openForWriteBeneath(root: string, rel: string): Promise<FileHandle> {
  const segs = parts(rel);
  const last = segs.at(-1);
  if (last === undefined) throw Object.assign(new Error("not a file path"), { code: "EISDIR" });
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW;
  if (process.platform !== "linux") {
    // shortcut: no openat emulation off Linux; upgrade if a non-Linux deployment needs the same guarantee
    const target = join(root, ...segs);
    await mkdir(dirname(target), { recursive: true });
    return open(target, flags, 0o666);
  }
  let dir = await open(root, DIR_FLAGS);
  try {
    for (const seg of segs.slice(0, -1)) {
      const at = `${FD_DIR}/${dir.fd}/${seg}`;
      let next: FileHandle;
      try {
        next = await open(at, DIR_FLAGS | constants.O_NOFOLLOW);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
        await mkdir(at).catch((err: NodeJS.ErrnoException) => { if (err.code !== "EEXIST") throw err; });
        next = await open(at, DIR_FLAGS | constants.O_NOFOLLOW);
      }
      await dir.close();
      dir = next;
    }
    return await open(`${FD_DIR}/${dir.fd}/${last}`, flags, 0o666);
  } finally {
    await dir.close().catch(() => {});
  }
}
