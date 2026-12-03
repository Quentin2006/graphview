// Shared (browser + server) types of the settings API. Pure types and small helpers only.
// No route here ever carries a secret: API keys and tokens go in, never out.

/** The chat APIs a custom endpoint can speak. */
export type EndpointApi = "openai-completions" | "anthropic-messages" | "openai-responses";
export const ENDPOINT_APIS: readonly EndpointApi[] = ["openai-completions", "anthropic-messages", "openai-responses"];

/**
 * Provider ids Graphview registers itself or the pi-ai catalog reserves: a custom endpoint id may never be one of them.
 * Order is also the display order of GET /providers.
 */
export const BUILTIN_PROVIDER_IDS: readonly string[] = ["anthropic", "openai", "openai-codex", "opencode-go", "opencode", "github-copilot"];
export const RESERVED_PROVIDER_IDS: readonly string[] = [
  ...BUILTIN_PROVIDER_IDS,
  "azure", "bedrock", "amazon-bedrock", "google", "google-vertex", "groq", "mistral", "xai", "openrouter",
  "deepseek", "cerebras", "together", "fireworks", "faux", "ollama", "lmstudio",
];

/** Endpoint ids are simple lowercase slugs. */
export const ENDPOINT_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** "provider/modelId" reference, e.g. "anthropic/claude-sonnet-4-5". */
export type ModelRefString = string;

/** One model a custom endpoint declares. */
export interface EndpointModel {
  id: string;
  name?: string;
  contextWindow?: number;
  reasoning?: boolean;
  maxTokens?: number;
  /** True when the model accepts images (screenshots). Default false. */
  images?: boolean;
}

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 16_384;

/** A custom endpoint as stored in settings.json (no secret, no hasKey). */
export interface EndpointConfig {
  id: string;
  name: string;
  baseUrl: string;
  api: EndpointApi;
  /** True for local servers that need no key: the endpoint counts as configured without one. */
  keyless?: boolean;
  models: EndpointModel[];
}

/** A custom endpoint as returned by the API. Never contains the key itself. */
export interface CustomEndpoint extends EndpointConfig {
  hasKey: boolean;
}

/** Body of POST /endpoints. `id` defaults to a slug of `name`. `apiKey` is stored in credentials.json, not settings. */
export interface EndpointInput {
  id?: string;
  name: string;
  baseUrl: string;
  api?: EndpointApi;
  keyless?: boolean;
  models: EndpointModel[];
  apiKey?: string;
}

/** Body of PUT /endpoints/:id: every field optional. `apiKey: null` removes the stored key. */
export interface EndpointPatch {
  name?: string;
  baseUrl?: string;
  api?: EndpointApi;
  keyless?: boolean;
  models?: EndpointModel[];
  apiKey?: string | null;
}

/** Which backend opens, reviews and merges per-node and graph PRs. */
export type PrBackend = "auto" | "github" | "local";
export const PR_BACKENDS: readonly PrBackend[] = ["auto", "github", "local"];

/** How many reviewer rounds a node gets before it fails into the inbox (1..5, default 3). */
export const DEFAULT_REVIEW_ROUNDS = 3;
export const MIN_REVIEW_ROUNDS = 1;
export const MAX_REVIEW_ROUNDS = 5;

/** The container/isolation settings. All additive with defaults; old settings.json stays valid. */
export interface IsolationSettings {
  prBackend: PrBackend;
  reviewRounds: number;
  /** null = use the node's own model (the default). "provider/modelId" otherwise. */
  reviewModel: ModelRefString | null;
}

/** The three model roles a user can pick. null = not set (automatic). */
export interface ModelSettings {
  architectModel: ModelRefString | null;
  defaultNodeModel: ModelRefString | null;
  titleModel: ModelRefString | null;
}
export type ModelRole = keyof ModelSettings;
export const MODEL_ROLES: readonly ModelRole[] = ["architectModel", "defaultNodeModel", "titleModel"];

/**
 * GET /settings. `effective` is what each role resolves to right now (null when no model is configured).
 * The isolation fields are optional on the wire so older servers (and test fakes) stay assignable;
 * the updated settings API always sends them, filled with the defaults from IsolationSettings.
 */
export interface SettingsView extends ModelSettings, Partial<IsolationSettings> {
  effective: ModelSettings;
  /** Whether Podman is installed and usable (see GET /podman/status). */
  podmanAvailable?: boolean;
  /** True when at least one model of a configured provider exists. */
  ready: boolean;
  customEndpoints: CustomEndpoint[];
}

/** Body of PUT /settings. null clears a role, undefined leaves it. */
export interface SettingsPatch extends Partial<IsolationSettings> {
  architectModel?: ModelRefString | null;
  defaultNodeModel?: ModelRefString | null;
  titleModel?: ModelRefString | null;
}

/** GET /podman/status: cached availability plus setup instructions when missing. */
export interface PodmanStatus {
  available: boolean;
  version?: string;
  /** Populated only when !available. */
  commands?: Record<"arch" | "debian" | "fedora" | "macos", string>;
  /** Rootless subuid/subgid hint, present when unavailable. */
  rootlessHint?: string;
  error?: string;
}

/** An entry of GET /models (models of configured providers only). */
export interface ModelOption {
  ref: ModelRefString;
  provider: string;
  providerName: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** True when the model declares image input: the Architect and nodes can be shown screenshots. */
  images: boolean;
  /** True for models of a custom endpoint. */
  custom?: boolean;
}

/** An entry of GET /providers. */
export interface ProviderStatus {
  id: string;
  name: string;
  configured: boolean;
  /** How it is configured, when configured. */
  authType?: "oauth" | "api_key";
  /** Where the credential comes from: "stored credential", "OAuth", an env var name, ... */
  source?: string;
  supportsOAuth: boolean;
  supportsApiKey: boolean;
  /** True when OAuth sign-in is backed by a paid subscription (Claude Pro/Max, ChatGPT Plus/Pro). */
  subscription?: boolean;
  /** Label of the OAuth login option, e.g. "Anthropic (Claude Pro/Max)". */
  oauthName?: string;
  custom?: boolean;
  /** Custom endpoints only. */
  keyless?: boolean;
}

export type LoginType = "oauth" | "api_key";

/** Body of PUT /providers/:id/key. */
export interface KeyInput { key: string }

/** Progress notes of a login flow, in order. */
export type LoginEvent =
  | { type: "info"; message: string; links?: { url: string; label?: string }[] }
  | { type: "auth_url"; url: string; instructions?: string }
  | { type: "device_code"; userCode: string; verificationUri: string; intervalSeconds?: number; expiresInSeconds?: number }
  | { type: "progress"; message: string };

export type LoginPromptType = "text" | "secret" | "select" | "manual_code";

/** A question the login flow is waiting on. Answer it with POST /logins/:sid/answer. */
export interface LoginPrompt {
  id: string;
  type: LoginPromptType;
  message: string;
  placeholder?: string;
  /** select prompts only; the answer text is the chosen option id. */
  options?: { id: string; label: string; description?: string }[];
}

/** Response of POST /providers/:id/login. */
export interface LoginStarted { sessionId: string }

/** GET /logins/:sid. */
export interface LoginState {
  sessionId: string;
  providerId: string;
  type: LoginType;
  status: "running" | "done" | "error";
  events: LoginEvent[];
  prompt: LoginPrompt | null;
  error?: string;
}

/** Body of POST /logins/:sid/answer. */
export interface LoginAnswer { promptId: string; text: string }

/** POST /endpoints/probe. `endpointId` reuses that endpoint's stored key when no apiKey is given. */
export interface ProbeInput { baseUrl: string; apiKey?: string; api?: EndpointApi; endpointId?: string }
export interface ProbeResult { models: string[] }

/** POST /endpoints/:id/test. */
export interface TestResult { ok: boolean; message: string }

/** Error body of every settings route. */
export interface ApiErrors { errors: string[] }

/** "provider/modelId" -> parts, or undefined when malformed. */
export function splitModelRef(ref: string): { provider: string; id: string } | undefined {
  const i = ref.indexOf("/");
  if (i <= 0 || i === ref.length - 1) return undefined;
  return { provider: ref.slice(0, i), id: ref.slice(i + 1) };
}

/** A URL-safe slug of a display name, usable as an endpoint id candidate. */
export function slugify(name: string): string {
  const s = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/g, "");
  return s || "endpoint";
}
