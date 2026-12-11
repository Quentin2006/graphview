// Race-free confined file open: pin each directory by fd and walk components with O_NOFOLLOW,
// so a symlink swapped in after (or during) the checks above can never redirect the open outside
// the root. Symlinks that stay beneath the root are resolved lexically (checked against the root)
// and re-walked from the pinned root fd, which preserves the old in-root symlink behaviour.
// On Linux components are addressed as /proc/self/fd/<dirfd>/<name>, which pins the parent inode;
// other platforms fall back to path opens with O_NOFOLLOW (shortcut: intermediate-dir swaps on
// non-Linux are still a residual race, upgrade to openat2/openat when native support lands).
import { constants } from "node:fs";
import { lstat, mkdir, open, readlink, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";

export class ConfineError extends Error {}
/** The path (or a symlink component in it) resolves outside every allowed root. */
export class ConfineEscapeError extends ConfineError {}
/** The path does not exist under any allowed root. */
export class ConfineNotFoundError extends ConfineError {}

const inside = (root: string, p: string) => p === root || p.startsWith(root + sep);
const MAX_SYMLINK_RESTARTS = 40;
const { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_TRUNC, O_DIRECTORY, O_NOFOLLOW } = constants;

export interface ConfinedOpenOptions {
  /** Directory mode for the returned handle: "read" (default), "write" (truncate/create), or "modify" (read+write, no create). */
  mode?: "read" | "write" | "modify";
  /** Create missing parent directories (write mode). */
  createDirs?: boolean;
  escapeMessage?: string;
  missingMessage?: string;
}

const fdChild = (dirFh: FileHandle, name: string, absDir: string): string =>
  process.platform === "linux" ? `/proc/self/fd/${dirFh.fd}/${name}` : join(absDir, name);

/** Lexically resolve a symlink target against the root; rejects anything landing outside it. `rest` = components after the symlink. */
function resolveSymlinkTarget(root: string, dirSegs: string[], rest: string[], target: string, escape: () => Error): string[] {
  const apply = (base: string[], parts: string[]): string[] | null => {
    const out = [...base];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") { if (!out.pop()) return null; continue; }
      out.push(part);
    }
    return out;
  };
  let segs: string[] | null;
  if (isAbsolute(target)) {
    const absSegs = apply([], target.split(/[\\/]+/));
    const abs = join(sep, ...(absSegs ?? []));
    if (!absSegs || !inside(root, abs)) throw escape();
    segs = relative(root, abs) ? relative(root, abs).split(sep) : [];
  } else {
    segs = apply(dirSegs, target.split(/[\\/]+/));
    if (!segs) throw escape();
  }
  return [...segs, ...rest];
}

async function openInRoot(root: string, segmentsIn: string[], opts: Required<Pick<ConfinedOpenOptions, "mode">> & ConfinedOpenOptions): Promise<{ fh: FileHandle; rel: string }> {
  const escape = () => new ConfineEscapeError(opts.escapeMessage ?? "path escapes the allowed folder");
  const missing = () => new ConfineNotFoundError(opts.missingMessage ?? "path does not exist");
  const flags = opts.mode === "write" ? O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW
    : opts.mode === "modify" ? O_RDWR | O_NOFOLLOW
    : O_RDONLY | O_NOFOLLOW;
  let segs = segmentsIn.filter((s) => s !== "" && s !== ".");
  // Pin the root once: a symlink restart re-walks from this fd, never by re-opening the path.
  let rootFh: FileHandle;
  try {
    // O_NOFOLLOW: `root` is already canonical, so a symlink here means the path was swapped
    // after realpath; fail closed instead of walking the outside target.
    rootFh = await open(root, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") throw missing();
    throw e;
  }
  let rootHandedOff = false;
  try {
    for (let restart = 0; restart <= MAX_SYMLINK_RESTARTS; restart++) {
      if (segs.length === 0) {
        // The path is the root (or resolved to it): hand back the pinned root dir handle.
        rootHandedOff = true;
        return { fh: rootFh, rel: "." };
      }
      let dirFh = rootFh;
      let owned = false; // dirFh is a child of this walk: close it unless it is handed off
      const dirSegs: string[] = [];
      try {
        for (let i = 0; i < segs.length; i++) {
          const name = segs[i]!;
          if (name === "..") throw escape();
          const last = i === segs.length - 1;
          const child = fdChild(dirFh, name, join(root, ...dirSegs));
          let lst;
          try {
            lst = await lstat(child);
          } catch (e) {
            const code = (e as NodeJS.ErrnoException).code;
            if (code !== "ENOENT" && code !== "ENOTDIR") throw e;
            if (last && opts.mode === "write") {
              // create below through the pinned parent fd
            } else if (!last && opts.createDirs && opts.mode === "write") {
              try { await mkdir(child); }
              catch (me) { if ((me as NodeJS.ErrnoException).code !== "EEXIST") throw me; }
              const next = await openDir(child);
              if (next === RESTART) break;
              if (owned) await dirFh.close();
              dirFh = next; owned = true; dirSegs.push(name); continue;
            } else throw missing();
          }
          if (lst?.isSymbolicLink()) {
            let target: string;
            try { target = await readlink(child); }
            catch { break; } // swapped mid-check: restart the walk and re-resolve
            segs = resolveSymlinkTarget(root, dirSegs, segs.slice(i + 1), target, escape);
            break; // restart with the resolved segments
          }
          if (!last) {
            if (lst && !lst.isDirectory()) throw missing();
            const next = await openDir(child);
            if (next === RESTART) break;
            if (owned) await dirFh.close();
            dirFh = next; owned = true; dirSegs.push(name); continue;
          }
          // Final component: open it once, nofollow, through the pinned parent fd.
          try {
            const fh = await open(child, flags, 0o666);
            if (owned) { await dirFh.close(); owned = false; }
            return { fh, rel: join(...dirSegs, name) };
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "ELOOP") break; // swapped to a symlink: restart and re-resolve
            if (opts.mode === "write" && (e as NodeJS.ErrnoException).code === "EISDIR") throw new ConfineError(opts.missingMessage ?? "path is a directory");
            throw e;
          }
        }
        // loop broke: a symlink restart (or a racy swap) rebuilt `segs`; walk again from the pinned root
      } finally {
        if (owned) await dirFh.close().catch(() => {});
      }
    }
    throw new ConfineError("too many levels of symbolic links");
  } finally {
    if (!rootHandedOff) await rootFh.close().catch(() => {});
  }
}

const RESTART = Symbol("restart");
async function openDir(path: string): Promise<FileHandle | typeof RESTART> {
  try {
    return await open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ELOOP") return RESTART; // became a symlink: caller restarts via lstat/readlink
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") throw new ConfineNotFoundError("path does not exist");
    throw e;
  }
}

/**
 * Open `segments` beneath the first root that holds it, keeping the handle pinned component by
 * component. Never re-opens a checked path string. Throws ConfineEscapeError when the path only
 * exists outside the roots, ConfineNotFoundError when it exists in none of them.
 */
export async function openConfinedFile(roots: readonly string[], segments: readonly string[], opts: ConfinedOpenOptions = {}): Promise<{ fh: FileHandle; root: string; rel: string }> {
  const o = { mode: "read" as const, ...opts };
  let escaped = false;
  for (const rootRaw of roots) {
    let root: string;
    try { root = await realpath(rootRaw); } catch { continue; }
    try {
      const { fh, rel } = await openInRoot(root, [...segments], o);
      return { fh, root, rel };
    } catch (e) {
      if (e instanceof ConfineEscapeError) { escaped = true; continue; }
      if (e instanceof ConfineNotFoundError) continue;
      throw e;
    }
  }
  if (escaped) throw new ConfineEscapeError(opts.escapeMessage ?? "path escapes the allowed folder");
  throw new ConfineNotFoundError(opts.missingMessage ?? "path does not exist");
}
