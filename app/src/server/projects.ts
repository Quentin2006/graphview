// The projects registry: ~/.config/graphview/projects.json, a list of absolute project paths.
// Nothing here ever reads ~/.pi; Graphview's config dir is the only config it touches.
import { realpathSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { configDir, projectId } from "./engine/paths.ts";
import { writeAtomic } from "./fsutil.ts";

export const projectsPath = () => join(configDir(), "projects.json");

export type PathCheck = { ok: true; path: string } | { ok: false; error: string };

/** Only real directories outside ~/.pi and Graphview's own config may become projects. */
export function validateProjectPath(input: unknown): PathCheck {
  if (typeof input !== "string" || input.trim() === "") return { ok: false, error: "path must be a non-empty string" };
  const abs = resolve(input.trim());
  let real: string;
  try {
    real = realpathSync(abs); // resolves symlinks before the protected-prefix check
  } catch {
    return { ok: false, error: "path does not exist" };
  }
  try {
    if (!statSync(real).isDirectory()) return { ok: false, error: "path is not a directory" };
  } catch (e) {
    return { ok: false, error: `path cannot be read: ${(e as Error).message}` };
  }
  // Segment-aware containment, after realpath on both sides: never let a project own or be owned by
  // ~/.pi or Graphview's config (including the home directory and / themselves).
  const segments = (p: string) => {
    let r = resolve(p);
    try { r = realpathSync(r); } catch {}
    return r.split(sep).filter(Boolean);
  };
  const contains = (parent: string, child: string) => {
    const a = segments(parent);
    const b = segments(child);
    return a.length > 0 && b.length >= a.length && a.every((part, i) => b[i] === part);
  };
  if (segments(real).length === 0) return { ok: false, error: "path is the filesystem root, which cannot be a project" };
  if (contains(real, resolve(homedir()))) return { ok: false, error: "path contains the home directory and cannot be a project" };
  for (const protectedDir of [resolve(homedir(), ".pi"), resolve(configDir())]) {
    if (contains(protectedDir, real) || contains(real, protectedDir)) {
      return { ok: false, error: `path overlaps the protected directory ${protectedDir}` };
    }
  }
  return { ok: true, path: real };
}

/** Stale or unsafe entries are skipped rather than breaking the whole app. */
export async function readProjects(): Promise<string[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(projectsPath(), "utf8"));
  } catch {
    return []; // a missing or corrupt registry must not take the app down
  }
  const list = Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const entry of list) {
    const check = validateProjectPath(entry);
    if (check.ok && !out.some((p) => projectId(p) === projectId(check.path))) out.push(check.path);
  }
  return out;
}

export type AddResult =
  | { ok: true; path: string; id: string }
  | { ok: false; status: 400 | 409; error: string };

export async function addProject(input: unknown, alreadyOpen: string[] = []): Promise<AddResult> {
  const check = validateProjectPath(input);
  if (!check.ok) return { ok: false, status: 400, error: check.error };
  const id = projectId(check.path);
  const current = await readProjects();
  if (alreadyOpen.includes(id) || current.some((p) => projectId(p) === id)) {
    return { ok: false, status: 409, error: "project is already open" };
  }
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writeAtomic(projectsPath(), JSON.stringify([...current, check.path], null, 2) + "\n");
  return { ok: true, path: check.path, id };
}
