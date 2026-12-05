export interface DetectedCapabilities { images?: boolean; contextWindow?: number; maxTokens?: number; reasoning?: boolean; name?: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const record = (value: unknown): Record<string, unknown> => isRecord(value) ? value : {};
const positiveInteger = (...values: unknown[]): number | undefined =>
  values.find((value): value is number => typeof value === "number" && Number.isInteger(value) && value > 0);

/** Read one item of a /models response. Returns only the fields the metadata really states. Never throws. */
export function detectCapabilities(item: unknown): DetectedCapabilities {
  try {
    if (!isRecord(item)) return {};
    const modalities = record(item.modalities);
    const architecture = record(item.architecture);
    const capabilities = record(item.capabilities);
    const supports = record(capabilities.supports);
    const limit = record(item.limit);
    const topProvider = record(item.top_provider);
    const inputArrays = [modalities.input, architecture.input_modalities].filter(Array.isArray);
    const hasImage = inputArrays.some((input) => input.some((value: unknown) =>
      typeof value === "string" && (value === "image" || value.startsWith("image/"))));
    const images = hasImage || supports.vision === true || item.type === "vlm" ||
      (Array.isArray(item.capabilities) && item.capabilities.includes("vision")) ||
      modalities.vision === true || item.vision === true || item.supports_vision === true
      ? true : inputArrays.some((input) => input.length > 0) ? false : undefined;
    const contextWindow = positiveInteger(limit.context, item.context_length, item.context_window,
      item.max_context_length, item.max_input_tokens, topProvider.context_length);
    const maxTokens = positiveInteger(limit.output, item.max_output_tokens, item.max_tokens, topProvider.max_completion_tokens);
    const supported = record(capabilities.reasoning).supported;
    const reasoning = typeof supported === "boolean" ? supported : typeof item.reasoning === "boolean" ? item.reasoning : undefined;
    const name = [item.name, item.display_name].find((value): value is string =>
      typeof value === "string" && value.trim().length > 0 && value.trim().length <= 200)?.trim();
    return {
      ...(images !== undefined ? { images } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(reasoning !== undefined ? { reasoning } : {}),
      ...(name !== undefined ? { name } : {}),
    };
  } catch {
    return {};
  }
}

/** The public models.dev catalog: provider id -> model id -> raw entry. */
export type ModelsDevCatalog = Record<string, { models?: Record<string, unknown> }>;

/** Fetch https://models.dev/api.json once (timeout 10s). Returns undefined on any failure. */
export async function fetchModelsDev(doFetch: typeof fetch = fetch, signal?: AbortSignal): Promise<ModelsDevCatalog | undefined> {
  try {
    const timeout = AbortSignal.timeout(10_000);
    const res = await doFetch("https://models.dev/api.json", { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!res.ok) return undefined;
    const catalog: unknown = await res.json();
    return isRecord(catalog) ? catalog as ModelsDevCatalog : undefined;
  } catch {
    return undefined;
  }
}

/** Look a model up in the catalog (exact provider+id first, then the same id under any provider). */
export function lookupModelsDev(catalog: ModelsDevCatalog | undefined, providerId: string, modelId: string): DetectedCapabilities {
  if (!isRecord(catalog)) return {};
  const modelsFor = (provider: unknown) => record(record(provider).models);
  const exact = modelsFor(catalog[providerId]);
  if (Object.hasOwn(exact, modelId)) return detectCapabilities(exact[modelId]);
  for (const provider of Object.values(catalog)) {
    const models = modelsFor(provider);
    if (Object.hasOwn(models, modelId)) return detectCapabilities(models[modelId]);
  }
  return {};
}

/** detected wins, the models.dev fallback fills gaps; images defaults to false when nobody knows. */
export function mergeCapabilities(detected: DetectedCapabilities, fallback: DetectedCapabilities): DetectedCapabilities & { images: boolean } {
  return {
    ...((detected.contextWindow ?? fallback.contextWindow) !== undefined ? { contextWindow: detected.contextWindow ?? fallback.contextWindow } : {}),
    ...((detected.maxTokens ?? fallback.maxTokens) !== undefined ? { maxTokens: detected.maxTokens ?? fallback.maxTokens } : {}),
    ...((detected.reasoning ?? fallback.reasoning) !== undefined ? { reasoning: detected.reasoning ?? fallback.reasoning } : {}),
    ...((detected.name ?? fallback.name) !== undefined ? { name: detected.name ?? fallback.name } : {}),
    images: detected.images ?? fallback.images ?? false,
  };
}
