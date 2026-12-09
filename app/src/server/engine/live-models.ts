import type { Api, Model } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { detectCapabilities, fetchModelsDev, lookupModelsDev, mergeCapabilities, type ModelsDevCatalog } from "./model-capabilities.ts";

type OpenCodeId = "opencode" | "opencode-go";
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const thinkingLevels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** A null off mapping tells pi-ai to omit the unsupported "none" value. */
export function sanitizeThinkingLevelMap(raw: unknown, omitUnspecifiedOff = false): Model<Api>["thinkingLevelMap"] {
  const input = record(raw);
  const map: NonNullable<Model<Api>["thinkingLevelMap"]> = {};
  for (const level of thinkingLevels) {
    const value = input[level];
    if (value === "none") {
      if (level === "off") map.off = null;
    } else if (value === null || typeof value === "string") {
      map[level] = value;
    }
  }
  if (omitUnspecifiedOff && map.off === undefined) map.off = null;
  return Object.keys(map).length ? map : undefined;
}

const apiMap = {
  responses: "openai-responses",
  "chat-completions": "openai-completions",
  messages: "anthropic-messages",
  "generate-content": "google-generative-ai",
} as const;
type ApiKey = keyof typeof apiMap;
const apiOrder = Object.keys(apiMap) as ApiKey[];
const price = (value: unknown): number => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
// pi-ai Responses otherwise sends "none" for newly discovered reasoning models with no off mapping.
const discoveredThinking = (raw: unknown, api: Api, reasoning: boolean) =>
  sanitizeThinkingLevelMap(raw, api === "openai-responses" && reasoning);

/** Convert a live list without changing any of the hand-tuned bundled models. */
export function opencodeLiveModels(providerId: OpenCodeId, data: unknown, catalogIds: ReadonlySet<string>, devCatalog?: ModelsDevCatalog): { added: Model<Api>[]; liveIds: Set<string> } {
  const added: Model<Api>[] = [];
  const liveIds = new Set<string>();
  const items = record(data).data;
  if (!Array.isArray(items)) return { added, liveIds };
  for (const raw of items) {
    const item = record(raw);
    if (item.type !== "chat" || typeof item.id !== "string" || !item.id) continue;
    const id = item.id;
    if (liveIds.has(id)) continue;
    liveIds.add(id);
    if (catalogIds.has(id)) continue;
    const apis = record(item.api);
    const supported = (key: string): key is ApiKey => Object.hasOwn(apiMap, key) && typeof record(apis[key]).base_url === "string" && (record(apis[key]).base_url as string).length > 0;
    const key = typeof item.recommended_api === "string" && supported(item.recommended_api)
      ? item.recommended_api : apiOrder.find(supported);
    if (!key) continue;
    const api = apiMap[key];
    const rawBaseUrl = record(apis[key]).base_url as string;
    let url: URL;
    try { url = new URL(rawBaseUrl); } catch { continue; }
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) continue;
    const baseUrl = api === "anthropic-messages" ? rawBaseUrl.replace(/\/v1\/?$/, "") : rawBaseUrl;
    const capabilities = mergeCapabilities(detectCapabilities(item), lookupModelsDev(devCatalog, providerId, id));
    const reasoning = capabilities.reasoning ?? false;
    const thinkingLevelMap = discoveredThinking(item.thinkingLevelMap, api, reasoning);
    const contextWindow = capabilities.contextWindow ?? 128000;
    const textCost = record(record(item.cost).text);
    const inputCost = record(textCost.input);
    const cache = record(inputCost.cache);
    added.push({
      id, name: typeof item.name === "string" ? item.name : id, api, provider: providerId, baseUrl,
      reasoning, ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      input: capabilities.images ? ["text", "image"] : ["text"],
      cost: { input: price(inputCost.price), output: price(record(textCost.output).price), cacheRead: price(cache.read), cacheWrite: price(cache.write) },
      contextWindow, maxTokens: capabilities.maxTokens ?? Math.min(32000, contextWindow), type: "chat",
      ...(api === "openai-completions" ? { compat: { supportsStore: false, supportsStrictMode: true, maxTokensField: "max_tokens" as const } } : {}),
    } as Model<Api>);
  }
  return { added, liveIds };
}

/** Wrap the bundled provider, preserving all of its stream and classifier implementations. */
export function dynamicOpenCodeProvider(base: Provider, listUrl: string, doFetch?: typeof fetch): Provider {
  if (base.id !== "opencode" && base.id !== "opencode-go") throw new Error("Not an OpenCode provider");
  const providerId: OpenCodeId = base.id;
  const catalog = base.getModels();
  const catalogIds = new Set(catalog.map((model) => model.id));
  let visible: readonly Model<Api>[] = catalog;
  const otherModels = (base.getAllModels?.() ?? catalog).filter((model) => model.type !== undefined && model.type !== "chat");
  return {
    ...base,
    getModels: () => visible,
    getAllModels: () => [...visible, ...otherModels],
    async refreshModels(context) {
      if (context.stored) {
        // Store the complete visible chat list so an empty list also survives restart.
        const stored = context.stored.models.filter((model): model is Model<Api> => model.provider === providerId && (model.type === undefined || model.type === "chat"));
        const byId = new Map(stored.map((model) => [model.id, model]));
        const discovered = stored.filter((model) => !catalogIds.has(model.id)).map((model) => {
          const thinkingLevelMap = discoveredThinking(model.thinkingLevelMap, model.api, model.reasoning);
          return { ...model, thinkingLevelMap };
        });
        const restored = [...catalog.filter((model) => byId.has(model.id)), ...discovered];
        if (!await context.publish({ update: () => { visible = restored; } })) return;
      }
      if (!context.allowNetwork) return;
      const signal = AbortSignal.any([context.signal, AbortSignal.timeout(15_000)]);
      const request = doFetch ?? fetch;
      try {
        const key = context.credential?.type === "api_key" ? context.credential.key : undefined;
        const response = await request(listUrl, { signal, redirect: "manual", ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}) });
        if (!response.ok) throw new Error("HTTP failure");
        const data: unknown = await response.json();
        if (!Array.isArray(record(data).data)) throw new Error("Invalid list");
        signal.throwIfAborted();
        const items = record(data).data as unknown[];
        const needsDev = items.some((item) => {
          const value = record(item);
          return value.type === "chat" && typeof value.id === "string" && !Array.isArray(record(value.modalities).input);
        });
        const devCatalog = needsDev ? await fetchModelsDev(request, signal) : undefined;
        signal.throwIfAborted();
        const { added, liveIds } = opencodeLiveModels(providerId, data, catalogIds, devCatalog);
        const next = [...catalog.filter((model) => liveIds.has(model.id)), ...added];
        await context.publish({ persist: { models: next, checkedAt: Date.now() }, update: () => { visible = next; } });
      } catch {
        // Never expose upstream errors, response bodies, URLs, or credentials.
        throw new Error(`Failed to fetch ${providerId} model list`);
      }
    },
  };
}
