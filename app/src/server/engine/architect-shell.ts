import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { projectDataDir } from "./paths.ts";

export type ArchitectShellMode = "container" | "host";
export interface ArchitectContainerState { version: 1; fingerprint: string; imageHash: string }
export const ARCHITECT_CONTAINER_LABEL = "graphview.purpose";

const dataPath = (projectDir: string, dataDir?: string) => dataDir ?? projectDataDir(projectDir);
const modePath = (projectDir: string, dataDir?: string) => join(dataPath(projectDir, dataDir), "architect-shell.json");
const containerPath = (projectDir: string, dataDir?: string) => join(dataPath(projectDir, dataDir), "architect-container.json");
const queues = new Map<string, Promise<unknown>>();
const warnedModes = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warnedModes.has(key)) return;
  warnedModes.add(key);
  console.warn(`[graphview] ${message}`);
}

async function writeAtomic(path: string, value: unknown): Promise<void> {
  const previous = queues.get(path) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(async () => {
    await mkdir(dirname(path), { recursive: true });
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  });
  queues.set(path, next);
  try { await next; } finally { if (queues.get(path) === next) queues.delete(path); }
}

export async function readShellMode(projectDir: string, dataDir?: string): Promise<ArchitectShellMode> {
  const override = process.env.GRAPHVIEW_ARCHITECT_SHELL;
  if (override === "host" || override === "container") {
    warnOnce("override", `GRAPHVIEW_ARCHITECT_SHELL=${override} overrides per-project Architect shell settings`);
    return override;
  }
  try {
    const parsed = JSON.parse(await readFile(modePath(projectDir, dataDir), "utf8"));
    if (parsed?.version === 1 && (parsed.mode === "host" || parsed.mode === "container")) return parsed.mode;
    warnOnce(modePath(projectDir, dataDir), "invalid Architect shell settings; using container mode");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") warnOnce(modePath(projectDir, dataDir), "corrupt Architect shell settings; using container mode");
  }
  return "container";
}

export async function writeShellMode(projectDir: string, mode: ArchitectShellMode, dataDir?: string): Promise<void> {
  await writeAtomic(modePath(projectDir, dataDir), { version: 1, mode, updatedAt: new Date().toISOString() });
}

export async function readContainerState(projectDir: string, dataDir?: string): Promise<ArchitectContainerState | null> {
  try {
    const parsed = JSON.parse(await readFile(containerPath(projectDir, dataDir), "utf8"));
    if (parsed?.version === 1 && typeof parsed.fingerprint === "string" && typeof parsed.imageHash === "string") return parsed;
  } catch { /* missing or corrupt state is recreated */ }
  return null;
}

export async function writeContainerState(projectDir: string, state: ArchitectContainerState, dataDir?: string): Promise<void> {
  await writeAtomic(containerPath(projectDir, dataDir), state);
}
