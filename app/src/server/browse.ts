// Read-only folder listing used by the UI to pick a project folder.
import { readdir, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { homedir } from "node:os";
import type { BrowseEntry, BrowseResult } from "../shared/browse.ts";

export type BrowseOutcome =
  | { ok: true; result: BrowseResult }
  | { ok: false; status: 400 | 403 | 404; error: string };

const isDir = async (p: string): Promise<boolean> => {
  try { return (await stat(p)).isDirectory(); } catch { return false; }
};

export async function browseDir(path: string | undefined, opts: { showHidden?: boolean } = {}): Promise<BrowseOutcome> {
  const home = homedir();
  const requested = path === undefined || path.trim() === "" ? home : path;
  if (!isAbsolute(requested)) return { ok: false, status: 400, error: "path must be absolute" };

  let real: string;
  try { real = await realpath(requested); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return { ok: false, status: 403, error: `cannot read ${requested}: permission denied` };
    if (code === "ENOTDIR" || code === "ENOENT" || code === "ELOOP") return { ok: false, status: 404, error: `no such folder: ${requested}` };
    return { ok: false, status: 404, error: `no such folder: ${requested}` };
  }

  let isDirectory: boolean;
  try { isDirectory = (await stat(real)).isDirectory(); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return { ok: false, status: 403, error: `cannot read ${real}: permission denied` };
    return { ok: false, status: 404, error: `no such folder: ${requested}` };
  }
  if (!isDirectory) return { ok: false, status: 400, error: `not a folder: ${real}` };

  let names: import("node:fs").Dirent[];
  try { names = await readdir(real, { withFileTypes: true }); } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { ok: false, status: 404, error: `no such folder: ${requested}` };
    return { ok: false, status: 403, error: `cannot read ${real}: ${code === "EACCES" || code === "EPERM" ? "permission denied" : (e as Error).message}` };
  }

  const entries: BrowseEntry[] = [];
  for (const d of names) {
    if (!opts.showHidden && d.name.startsWith(".")) continue;
    const full = join(real, d.name);
    // Symlinks are followed; broken or unreadable ones are skipped.
    if (!(d.isDirectory() || (d.isSymbolicLink() && await isDir(full)))) continue;
    const isProject = (await isDir(join(full, ".git"))) || (await isDir(join(full, ".graph")));
    entries.push({ name: d.name, path: full, isProject });
  }
  entries.sort((a, b) => {
    const x = a.name.toLowerCase(), y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });

  const up = dirname(real);
  return { ok: true, result: { path: real, parent: up === real ? null : up, home, entries } };
}
