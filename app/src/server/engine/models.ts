import { createModels } from "@earendil-works/pi-ai/models";
import { FileCredentialStore } from "./credentials.ts";
import { builtinProviders, registerEndpoint } from "./providers.ts";
import { SettingsService } from "./settings.ts";

/**
 * Real-provider Models wired to Graphview's own credential store only (never ~/.pi):
 * anthropic (OAuth + key), openai (key), openai-codex (ChatGPT subscription) and every custom endpoint in settings.json.
 * Custom endpoints can be added/changed/removed later through `settings` and are live immediately.
 */
export function createGraphviewModels(store = new FileCredentialStore(), settingsFile?: string) {
  const models = createModels({ credentials: store });
  for (const p of builtinProviders()) models.setProvider(p);
  const settings = new SettingsService({ models, store, ...(settingsFile ? { path: settingsFile } : {}) });
  for (const ep of settings.get().customEndpoints) registerEndpoint(models, ep);
  return { models, store, settings };
}
