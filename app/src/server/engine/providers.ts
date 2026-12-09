import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ApiKeyAuth, LoginOptions } from "@earendil-works/pi-ai";
import { createProvider, type MutableModels, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { githubCopilotProvider } from "@earendil-works/pi-ai/providers/github-copilot";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { opencodeGoProvider } from "@earendil-works/pi-ai/providers/opencode-go";
import { opencodeProvider } from "@earendil-works/pi-ai/providers/opencode";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";
import {
  BUILTIN_PROVIDER_IDS, DEFAULT_CONTEXT_WINDOW, DEFAULT_MAX_TOKENS, ENDPOINT_APIS, ENDPOINT_ID_RE, RESERVED_PROVIDER_IDS,
  type EndpointApi, type EndpointConfig, type EndpointModel,
} from "../../shared/settings.ts";
import { configDir } from "./paths.ts";
import { dynamicOpenCodeProvider, sanitizeThinkingLevelMap } from "./live-models.ts";
import { dynamicCatalogProvider } from "./live-models-others.ts";

/** Sent as the api key to keyless servers: SDKs refuse an empty key, local servers ignore it. */
export const KEYLESS_PLACEHOLDER = "not-needed";

function sanitizeModel(model: Model<Api>): Model<Api> {
  return model.thinkingLevelMap && Object.values(model.thinkingLevelMap).includes("none")
    ? { ...model, thinkingLevelMap: sanitizeThinkingLevelMap(model.thinkingLevelMap) }
    : model;
}

function sanitizeBuiltinCatalog(provider: Provider): Provider {
  return {
    ...provider,
    getModels: () => provider.getModels().map(sanitizeModel),
    getAllModels: () => (provider.getAllModels?.() ?? provider.getModels()).map((model) =>
      model.type === undefined || model.type === "chat" ? sanitizeModel(model) : model),
  };
}

/**
 * The built-in providers Graphview wires:
 * Anthropic (OAuth + key), OpenAI (key), OpenAI Codex (ChatGPT subscription OAuth),
 * OpenCode Go (API key), OpenCode Zen (API key), GitHub Copilot (subscription device-code OAuth or token).
 */
export function builtinProviders(): Provider[] {
  return [
    dynamicCatalogProvider(sanitizeBuiltinCatalog(anthropicProvider())),
    dynamicCatalogProvider(sanitizeBuiltinCatalog(openaiProvider())),
    sanitizeBuiltinCatalog(openaiCodexProvider()),
    dynamicOpenCodeProvider(sanitizeBuiltinCatalog(opencodeGoProvider()), "https://opencode.ai/zen/go/v1/models"),
    dynamicOpenCodeProvider(sanitizeBuiltinCatalog(opencodeProvider()), "https://opencode.ai/zen/v1/models"),
    sanitizeBuiltinCatalog(githubCopilotProvider()),
  ];
}

export const isBuiltinProvider = (id: string): boolean => BUILTIN_PROVIDER_IDS.includes(id);

// ---------------------------------------------------------------- validation

export type Checked<T> = { ok: true; value: T } | { ok: false; errors: string[] };

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** http(s) URL without credentials, query or fragment; returns it without a trailing slash. */
export function checkBaseUrl(value: unknown): Checked<string> {
  if (typeof value !== "string" || value.trim() === "") return { ok: false, errors: ["baseUrl must be a non-empty string"] };
  let u: URL;
  try { u = new URL(value.trim()); } catch { return { ok: false, errors: ["baseUrl must be a valid URL like http://localhost:1234/v1"] }; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return { ok: false, errors: ["baseUrl must start with http:// or https://"] };
  if (u.username || u.password) return { ok: false, errors: ["baseUrl must not contain credentials; store the key separately"] };
  if (u.search || u.hash) return { ok: false, errors: ["baseUrl must not have a query string or fragment"] };
  return { ok: true, value: `${u.origin}${u.pathname.replace(/\/+$/, "")}` };
}

export function checkEndpointId(value: unknown): Checked<string> {
  if (typeof value !== "string" || !ENDPOINT_ID_RE.test(value)) {
    return { ok: false, errors: ["id must be a lowercase slug: letters, digits and - (max 40 characters, starting with a letter or digit)"] };
  }
  if (RESERVED_PROVIDER_IDS.includes(value)) return { ok: false, errors: [`"${value}" is a built-in provider id; choose another`] };
  return { ok: true, value };
}

const posInt = (v: unknown, max = 100_000_000): v is number => typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= max;

export function checkEndpointModels(value: unknown): Checked<EndpointModel[]> {
  if (!Array.isArray(value)) return { ok: false, errors: ["models must be an array"] };
  if (value.length === 0) return { ok: false, errors: ["declare at least one model"] };
  if (value.length > 500) return { ok: false, errors: ["too many models (max 500)"] };
  const errors: string[] = [];
  const out: EndpointModel[] = [];
  const seen = new Set<string>();
  value.forEach((raw, i) => {
    const at = `models[${i}]`;
    if (!isRecord(raw)) return void errors.push(`${at} must be an object`);
    const { id, name, contextWindow, reasoning, maxTokens, images } = raw;
    if (typeof id !== "string" || id.trim() === "" || id.length > 200 || /\s/.test(id.trim())) {
      return void errors.push(`${at}.id must be a non-empty string without spaces (max 200 characters)`);
    }
    const mid = id.trim();
    if (seen.has(mid)) return void errors.push(`${at}.id "${mid}" is declared twice`);
    seen.add(mid);
    const m: EndpointModel = { id: mid };
    if (name !== undefined && name !== null && name !== "") {
      if (typeof name !== "string" || name.length > 200) errors.push(`${at}.name must be a string (max 200 characters)`);
      else m.name = name.trim();
    }
    if (contextWindow !== undefined && contextWindow !== null) {
      if (!posInt(contextWindow)) errors.push(`${at}.contextWindow must be a positive integer`);
      else m.contextWindow = contextWindow;
    }
    if (maxTokens !== undefined && maxTokens !== null) {
      if (!posInt(maxTokens)) errors.push(`${at}.maxTokens must be a positive integer`);
      else m.maxTokens = maxTokens;
    }
    if (reasoning !== undefined && reasoning !== null) {
      if (typeof reasoning !== "boolean") errors.push(`${at}.reasoning must be true or false`);
      else m.reasoning = reasoning;
    }
    if (images !== undefined && images !== null) {
      if (typeof images !== "boolean") errors.push(`${at}.images must be true or false`);
      else if (images) m.images = true; // false is the default: not stored
    }
    out.push(m);
  });
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

const checkName = (value: unknown): Checked<string> =>
  typeof value === "string" && value.trim() !== "" && value.trim().length <= 80
    ? { ok: true, value: value.trim() }
    : { ok: false, errors: ["name must be a non-empty string (max 80 characters)"] };

const checkApi = (value: unknown): Checked<EndpointApi> =>
  typeof value === "string" && (ENDPOINT_APIS as readonly string[]).includes(value)
    ? { ok: true, value: value as EndpointApi }
    : { ok: false, errors: [`api must be one of ${ENDPOINT_APIS.join(", ")}`] };

/** Validate the stored shape of one endpoint (id included). Unknown fields are dropped; no secret ever passes through. */
export function checkEndpointConfig(raw: unknown): Checked<EndpointConfig> {
  if (!isRecord(raw)) return { ok: false, errors: ["endpoint must be an object"] };
  const errors: string[] = [];
  const id = checkEndpointId(raw.id);
  const name = checkName(raw.name);
  const baseUrl = checkBaseUrl(raw.baseUrl);
  const api = raw.api === undefined ? ({ ok: true, value: "openai-completions" } as const) : checkApi(raw.api);
  const models = checkEndpointModels(raw.models);
  for (const r of [id, name, baseUrl, api, models]) if (!r.ok) errors.push(...r.errors);
  if (raw.keyless !== undefined && typeof raw.keyless !== "boolean") errors.push("keyless must be true or false");
  if (errors.length || !id.ok || !name.ok || !baseUrl.ok || !api.ok || !models.ok) return { ok: false, errors };
  return {
    ok: true,
    value: {
      id: id.value, name: name.value, baseUrl: baseUrl.value, api: api.value,
      ...(raw.keyless === true ? { keyless: true } : {}), models: models.value,
    },
  };
}

// ---------------------------------------------------------------- custom endpoint providers

function endpointKeyAuth(ep: EndpointConfig): ApiKeyAuth {
  return {
    name: `${ep.name} API key`,
    login: async (interaction) => {
      interaction.signal.throwIfAborted();
      const key = await interaction.prompt({ type: "secret", message: `Enter the API key for ${ep.name}` });
      interaction.signal.throwIfAborted();
      return { type: "api_key", key: key.trim() };
    },
    resolve: async ({ credential, signal }) => {
      signal.throwIfAborted();
      if (credential?.key) return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
      if (ep.keyless) return { auth: { apiKey: KEYLESS_PLACEHOLDER }, source: "no key required" };
      return undefined;
    },
  };
}

const streamsFor = (api: EndpointApi) =>
  api === "anthropic-messages" ? anthropicMessagesApi() : api === "openai-responses" ? openAIResponsesApi() : openAICompletionsApi();

/** The model objects of an endpoint, with defaults filled in. */
export function endpointModels(ep: EndpointConfig): Model<never>[] {
  return ep.models.map((m) => {
    const contextWindow = m.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    return {
      id: m.id,
      name: m.name ?? m.id,
      api: ep.api,
      provider: ep.id,
      baseUrl: ep.baseUrl,
      input: m.images ? ["text", "image"] : ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      reasoning: m.reasoning ?? false,
      contextWindow,
      maxTokens: m.maxTokens ?? Math.min(DEFAULT_MAX_TOKENS, contextWindow),
    } as unknown as Model<never>;
  });
}

/** One custom endpoint as a pi-ai provider (id = endpoint id). */
export function buildEndpointProvider(ep: EndpointConfig): Provider {
  const models = endpointModels(ep);
  const baseApi = streamsFor(ep.api);
  const url = new URL(ep.baseUrl);
  const isOpenCode = url.hostname === "opencode.ai" || url.hostname.endsWith(".opencode.ai");
  const api = isOpenCode ? withOpenCodeSessionHeader(baseApi) : baseApi;
  return createProvider({
    id: ep.id,
    name: ep.name,
    baseUrl: ep.baseUrl,
    auth: { apiKey: endpointKeyAuth(ep) },
    models: models as never,
    api,
  }) as Provider;
}

/** Add or replace a custom endpoint's provider: live immediately, no restart. */
export function registerEndpoint(models: MutableModels, ep: EndpointConfig): void {
  models.setProvider(buildEndpointProvider(ep));
}

/** Remove a custom endpoint's provider. Never removes a built-in. */
export function unregisterEndpoint(models: MutableModels, id: string): void {
  if (isBuiltinProvider(id)) throw new Error(`"${id}" is a built-in provider`);
  models.deleteProvider(id);
}

// ---------------------------------------------------------------- login helpers

/** A stable UUID for this installation (OpenAI's ChatGPT sign-in needs one), created on first use. */
export function deviceId(): string {
  const path = join(configDir(), "device-id");
  try {
    const v = readFileSync(path, "utf8").trim();
    if (/^[0-9a-f-]{36}$/i.test(v)) return v;
  } catch {}
  const id = randomUUID();
  try {
    mkdirSync(configDir(), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${id}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
  } catch {}
  return id;
}

/** Options for every models.login() call. */
export const loginOptions = (): LoginOptions => ({ getDeviceId: deviceId });
