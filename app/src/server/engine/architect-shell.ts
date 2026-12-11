import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type ArchitectShellMode = "container" | "host";
export interface ArchitectContainerState { version: 1; fingerprint: string; imageHash: string }
export const ARCHITECT_CONTAINER_LABEL = "architect-shell";

const queues = new Map<string, Promise<unknown>>();
const warnedModeFiles = new Set<string>();
const serialize = async <T>(path: string, fn: () => Promise<T>): Promise<T> => {
  const next = (queues.get(path) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(path, next);
  try { return await next; }
  finally { if (queues.get(path) === next) queues.delete(path); }
};

const shellPath = (dataDir: string) => join(dataDir, "architect-shell.json");
const containerPath = (dataDir: string) => join(dataDir, "architect-container.json");

async function atomicWrite(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true }).catch(() => {});
  }
}

export async function readShellMode(dataDir: string): Promise<ArchitectShellMode> {
  const override = process.env.GRAPHVIEW_ARCHITECT_SHELL;
  if (override === "host" || override === "container") return override;
  try {
    const value = JSON.parse(await readFile(shellPath(dataDir), "utf8"));
    if (value?.version === 1 && (value.mode === "host" || value.mode === "container")) return value.mode;
    if (!warnedModeFiles.has(dataDir)) {
      warnedModeFiles.add(dataDir);
      console.warn("[graphview] invalid Architect shell preference; using container mode");
    }
  } catch (error) {
    // No file is the normal default; only a real read error is worth a warning.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !warnedModeFiles.has(dataDir)) {
      warnedModeFiles.add(dataDir);
      const detail = error instanceof SyntaxError ? "invalid" : "unreadable";
      console.warn(`[graphview] ${detail} Architect shell preference; using container mode`);
    }
  }
  return "container";
}

export async function writeShellMode(dataDir: string, mode: ArchitectShellMode): Promise<void> {
  await serialize(shellPath(dataDir), () => atomicWrite(shellPath(dataDir), { version: 1, mode, updatedAt: new Date().toISOString() }));
}

export async function readContainerState(dataDir: string): Promise<ArchitectContainerState | null> {
  try {
    const value = JSON.parse(await readFile(containerPath(dataDir), "utf8"));
    if (value?.version === 1 && typeof value.fingerprint === "string" && typeof value.imageHash === "string") return value;
  } catch { /* missing or corrupt state means recreate when needed */ }
  return null;
}

export async function writeContainerState(dataDir: string, state: ArchitectContainerState): Promise<void> {
  await serialize(containerPath(dataDir), () => atomicWrite(containerPath(dataDir), state));
}
