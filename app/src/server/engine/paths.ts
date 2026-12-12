import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Graphview's own config dir. Never ~/.pi. GRAPHVIEW_CONFIG_DIR overrides it (tests only). */
export const configDir = (): string => process.env.GRAPHVIEW_CONFIG_DIR ?? join(homedir(), ".config", "graphview");
export const credentialsPath = (): string => join(configDir(), "credentials.json");
export const modelsCachePath = (): string => join(configDir(), "models-cache.json");
export const settingsPath = (): string => join(configDir(), "settings.json");
export const apiTokensPath = (): string => join(configDir(), "api-tokens.json");
export const pushPath = (): string => join(configDir(), "push.json");

/** Databases live OUTSIDE the repo (it may sit in a synced folder). GRAPHVIEW_DATA_DIR overrides (tests only). */
export const dataRoot = (): string => process.env.GRAPHVIEW_DATA_DIR ?? join(homedir(), ".local", "share", "graphview");

/** Stable per-project id: sha256 of the real absolute project path, first 16 hex. Also the route id. */
export function projectId(projectDir: string): string {
  let real = resolve(projectDir);
  try { real = realpathSync(real); } catch {}
  return createHash("sha256").update(real).digest("hex").slice(0, 16);
}

/** Stable per-project data dir: <dataRoot>/<projectId>. */
export function projectDataDir(projectDir: string): string {
  return join(dataRoot(), projectId(projectDir));
}
