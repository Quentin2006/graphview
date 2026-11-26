// Archived graph names live in the per-project app data dir, never in the project repo.
// Archiving is reversible and only hides a graph from the default list.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { projectDataDir } from "./engine/paths.ts";
import { readJson, writeAtomic } from "./fsutil.ts";

interface ArchiveState { archived: string[] }

const archiveFile = (projectDir: string) => join(projectDataDir(projectDir), "archived.json");

export async function readArchived(projectDir: string): Promise<string[]> {
  const state = await readJson<ArchiveState>(archiveFile(projectDir));
  return Array.isArray(state?.archived) ? state.archived.filter((n): n is string => typeof n === "string") : [];
}

export async function setArchived(projectDir: string, name: string, archived: boolean): Promise<void> {
  const dir = projectDataDir(projectDir);
  const current = new Set(await readArchived(projectDir));
  if (archived) current.add(name);
  else current.delete(name);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeAtomic(archiveFile(projectDir), JSON.stringify({ archived: [...current].sort() }, null, 2) + "\n");
}
