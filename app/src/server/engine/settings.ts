import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { Models } from "@earendil-works/pi-ai";
import { configDir, settingsPath } from "./paths.ts";

export interface ModelRef { provider: string; modelId: string }

/** The newest Claude Sonnet in the catalog: highest `claude-sonnet-<major>[-<minor>]`, undated ids only. */
export function newestSonnet(models: Models): string | undefined {
  let best: { id: string; key: number[] } | undefined;
  for (const m of models.getModels("anthropic")) {
    const hit = /^claude-sonnet-(\d+)(?:-(\d{1,2}))?$/.exec(m.id);
    if (!hit) continue;
    const key = [Number(hit[1]), Number(hit[2] ?? 0)];
    if (!best || key[0]! > best.key[0]! || (key[0] === best.key[0] && key[1]! > best.key[1]!)) best = { id: m.id, key };
  }
  return best?.id;
}

export const formatModel = (m: ModelRef) => `${m.provider}/${m.modelId}`;
export function parseModel(s: string): ModelRef {
  const i = s.indexOf("/");
  if (i <= 0 || i === s.length - 1) throw new Error(`model "${s}" must look like provider/modelId`);
  return { provider: s.slice(0, i), modelId: s.slice(i + 1) };
}

/** ~/.config/graphview/settings.json: { "defaultModel": "anthropic/claude-sonnet-5-5" }. Created on first use. */
export async function loadDefaultModel(models: Models): Promise<ModelRef> {
  const path = settingsPath();
  try {
    const s = JSON.parse(await readFile(path, "utf8")) as { defaultModel?: unknown };
    if (typeof s.defaultModel === "string" && s.defaultModel) return parseModel(s.defaultModel);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${path}: ${(e as Error).message}`);
  }
  const id = newestSonnet(models);
  if (!id) throw new Error("no Claude Sonnet found in the anthropic catalog; set defaultModel in settings.json");
  const ref = { provider: "anthropic", modelId: id };
  await mkdir(configDir(), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify({ defaultModel: formatModel(ref) }, null, 2) + "\n", { flag: "wx" }).catch(() => {});
  return ref;
}
