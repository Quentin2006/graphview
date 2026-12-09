import type { Api, CredentialStore, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import type { EndpointApi, EndpointModel, ProbeResult } from "../../shared/settings.ts";
import { sanitizeThinkingLevelMap } from "./live-models.ts";
import { detectCapabilities, fetchModelsDev, lookupModelsDev, mergeCapabilities, type ModelsDevCatalog } from "./model-capabilities.ts";
import type { SettingsService } from "./settings.ts";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Headers shared by endpoint probing and refresh. */
export function endpointListHeaders(api: EndpointApi, key?: string): Record<string, string> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (key) {
    if (api === "anthropic-messages") { headers["x-api-key"] = key; headers["anthropic-version"] = "2023-06-01"; }
    else headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

/** Parse all supported endpoint list shapes with the same limits as probing. */
export function parseEndpointModelList(json: unknown): ProbeResult | undefined {
  const list: unknown = Array.isArray(json) ? json : (record(json).data ?? record(json).models);
  if (!Array.isArray(list)) return undefined;
  const ids = new Set<string>();
  const details: NonNullable<ProbeResult["details"]> = Object.create(null);
  for (const m of list) {
    const item = record(m);
    if (typeof item.type === "string" && !["chat", "llm", "vlm", "model"].includes(item.type.toLowerCase())) continue;
    const id = typeof m === "string" ? m : typeof item.id === "string" ? item.id : typeof item.name === "string" ? item.name : undefined;
    if (id && id.length <= 200 && !/\s/.test(id)) {
      ids.add(id);
      if (typeof m === "object" && m !== null && !Array.isArray(m)) {
        const detected = detectCapabilities(m);
        if (Object.keys(detected).length) details[id] = detected;
      }
    }
    if (ids.size >= 1000) break;
  }
  return { models: [...ids], ...(Object.keys(details).length ? { details } : {}) };
}

/** Prefer the greatest numeric model version; discard dated aliases when an undated one exists. */
function newest(models: readonly Model<Api>[]): Model<Api> | undefined {
  return [...models].sort((a, b) => {
    const numbers = (id: string) => (id.match(/\d+/g) ?? []).filter((s) => s.length < 8).map(Number);
    const aa = numbers(a.id), bb = numbers(b.id);
    for (let i = 0; i < Math.max(aa.length, bb.length); i++) {
      const diff = (bb[i] ?? 0) - (aa[i] ?? 0);
      if (diff) return diff;
    }
    return a.id.length - b.id.length;
  })[0];
}

function sibling(catalog: readonly Model<Api>[], id: string): Model<Api> | undefined {
  const family = /^claude-(sonnet|opus|haiku)-/.exec(id)?.[0];
  return newest(family ? catalog.filter((model) => model.id.startsWith(family)) : []) ?? newest(catalog);
}

const forbiddenOpenAI = /embedding|tts|whisper|transcribe|dall-e|image|moderation|realtime|audio|search|computer-use/i;
function openAIChat(catalog: ModelsDevCatalog | undefined, id: string): boolean {
  const item = record(record(catalog?.openai?.models)[id]);
  const modalities = record(item.modalities);
  return !forbiddenOpenAI.test(id) && Array.isArray(modalities.input) && modalities.input.includes("text") &&
    Array.isArray(modalities.output) && modalities.output.includes("text");
}

/** Wrap the bundled Anthropic or OpenAI provider without changing its catalog or streaming. */
export function dynamicCatalogProvider(base: Provider, doFetch?: typeof fetch): Provider {
  if (base.id !== "anthropic" && base.id !== "openai") throw new Error("Unsupported catalog provider");
  const providerId = base.id;
  const catalog = base.getModels();
  const catalogIds = new Set(catalog.map((model) => model.id));
  const otherModels = (base.getAllModels?.() ?? catalog).filter((model) => model.type !== undefined && model.type !== "chat");
  let added: readonly Model<Api>[] = [];
  return {
    ...base,
    getModels: () => [...catalog, ...added],
    getAllModels: () => [...catalog, ...added, ...otherModels],
    async refreshModels(context) {
      if (context.stored) {
        const seen = new Set(catalogIds);
        const restored = context.stored.models.filter((model): model is Model<Api> => {
          if (model.provider !== providerId || (model.type !== undefined && model.type !== "chat") || seen.has(model.id)) return false;
          seen.add(model.id);
          return true;
        });
        if (!await context.publish({ update: () => {
          added = restored.map((model) => ({ ...model, thinkingLevelMap: sanitizeThinkingLevelMap(model.thinkingLevelMap) }));
        } })) return;
      }
      if (!context.allowNetwork) return;
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]);
      const request = doFetch ?? fetch;
      try {
        const credential = context.credential;
        const headers: Record<string, string> = {};
        if (providerId === "anthropic") {
          headers["anthropic-version"] = "2023-06-01";
          if (credential?.type === "oauth") { headers.Authorization = `Bearer ${credential.access}`; headers["anthropic-beta"] = "oauth-2025-04-20"; }
          else if (credential?.key) headers["x-api-key"] = credential.key;
          else throw new Error("Missing credential");
        } else {
          if (credential?.type !== "api_key" || !credential.key) throw new Error("Missing credential");
          headers.Authorization = `Bearer ${credential.key}`;
        }
        const items: unknown[] = [];
        let cursor: string | undefined;
        const cursors = new Set<string>();
        do {
          const url = providerId === "anthropic" ? new URL("https://api.anthropic.com/v1/models?limit=1000") : new URL("https://api.openai.com/v1/models");
          if (cursor) url.searchParams.set("after_id", cursor);
          const response = await request(url.toString(), { headers, signal, redirect: "manual" });
          if (!response.ok) throw new Error("HTTP failure");
          const data = record(await response.json());
          if (!Array.isArray(data.data)) throw new Error("Invalid list");
          items.push(...data.data);
          if (providerId !== "anthropic" || data.has_more !== true) break;
          if (typeof data.last_id !== "string" || !data.last_id || cursors.has(data.last_id)) throw new Error("Invalid cursor");
          cursor = data.last_id;
          cursors.add(cursor);
        } while (true);
        const dev = await fetchModelsDev(request, signal);
        signal.throwIfAborted();
        const seen = new Set(catalogIds);
        // Keep previously discovered entries when a later listing omits them.
        const next: Model<Api>[] = [...added];
        for (const model of added) seen.add(model.id);
        for (const raw of items) {
          const item = record(raw);
          const id = item.id;
          if (typeof id !== "string" || !id || seen.has(id)) continue;
          seen.add(id);
          if (typeof item.type === "string" && item.type !== "model" && item.type !== "chat") continue;
          if (providerId === "openai" && !openAIChat(dev, id)) continue;
          const template = providerId === "anthropic" ? sibling(catalog, id) : newest(catalog.filter((model) => /^gpt-/.test(model.id))) ?? newest(catalog);
          if (!template) continue;
          const caps = mergeCapabilities(detectCapabilities(item), lookupModelsDev(dev, providerId, id));
          const contextWindow = caps.contextWindow ?? 128000;
          const thinkingLevelMap = sanitizeThinkingLevelMap(providerId === "anthropic" ? template.thinkingLevelMap : undefined);
          next.push({
            id, name: providerId === "anthropic" && typeof item.display_name === "string" ? item.display_name : caps.name ?? id,
            provider: providerId, api: template.api, baseUrl: template.baseUrl,
            ...(template.compat ? { compat: template.compat } : {}),
            ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
            input: caps.images ? ["text", "image"] : ["text"], reasoning: caps.reasoning ?? false,
            contextWindow, maxTokens: caps.maxTokens ?? Math.min(32000, contextWindow),
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, type: "chat",
          } as Model<Api>);
        }
        await context.publish({ persist: { models: next, checkedAt: Date.now() }, update: () => { added = next; } });
      } catch {
        throw new Error(`Failed to fetch ${providerId} model list`);
      }
    },
  };
}

/** Append newly discovered endpoint models, retaining all existing settings. */
export async function refreshEndpointModels(settings: SettingsService, store: CredentialStore, doFetch: typeof fetch = fetch, signal?: AbortSignal): Promise<Array<{ id: string; name: string; status: "ok" | "error"; added: string[]; error?: string }>> {
  const endpoints = settings.get().customEndpoints;
  let devPromise: Promise<ModelsDevCatalog | undefined> | undefined;
  return Promise.all(endpoints.map(async (ep) => {
    try {
      const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
      const credential = await store.read(ep.id, { signal: requestSignal });
      const key = credential?.type === "api_key" ? credential.key : undefined;
      const response = await doFetch(`${ep.baseUrl}/models`, { headers: endpointListHeaders(ep.api, key), signal: requestSignal, redirect: "manual" });
      if (!response.ok) throw new Error("HTTP failure");
      const text = await response.text();
      if (text.length > 5_000_000) throw new Error("List too large");
      const parsed = parseEndpointModelList(JSON.parse(text));
      if (!parsed) throw new Error("Invalid list");
      const current = settings.endpoint(ep.id);
      if (!current || current.baseUrl !== ep.baseUrl || current.api !== ep.api) throw new Error("Endpoint changed");
      const seen = new Set(current.models.map((m) => m.id));
      const ids = parsed.models.filter((id) => !seen.has(id)).slice(0, Math.max(0, 500 - current.models.length));
      if (!ids.length) return { id: ep.id, name: ep.name, status: "ok" as const, added: [] };
      devPromise ??= fetchModelsDev(doFetch, signal);
      const dev = await devPromise;
      requestSignal.throwIfAborted();
      const extra: EndpointModel[] = ids.map((id) => {
        const caps = mergeCapabilities(parsed.details?.[id] ?? {}, lookupModelsDev(dev, ep.id, id));
        return { id, ...(caps.name ? { name: caps.name } : {}), ...(caps.images ? { images: true } : {}),
          ...(caps.contextWindow ? { contextWindow: caps.contextWindow } : {}), ...(caps.maxTokens ? { maxTokens: caps.maxTokens } : {}),
          ...(caps.reasoning !== undefined ? { reasoning: caps.reasoning } : {}) };
      });
      const added = await settings.appendEndpointModels(ep.id, extra, { baseUrl: ep.baseUrl, api: ep.api });
      return { id: ep.id, name: ep.name, status: "ok" as const, added };
    } catch {
      return { id: ep.id, name: ep.name, status: "error" as const, added: [], error: "Failed to refresh endpoint model list" };
    }
  }));
}
