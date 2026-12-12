// Shared (browser + server) types of the settings API. Pure types and small helpers only.
// No route here ever carries a secret: API keys and tokens go in, never out.
import type { RuntimeId } from "./runtime.ts";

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

/** Which backend opens and merges the single graph PR (there are no per-node PRs). */
export type PrBackend = "auto" | "github" | "local";
export const PR_BACKENDS: readonly PrBackend[] = ["auto", "github", "local"];

/** How a risky host command/check escalates: to the user ("ask"), or to an auto-reviewer first ("auto"). */
export type HostReview = "ask" | "auto";
export const HOST_REVIEWS: readonly HostReview[] = ["ask", "auto"];

/** The container/isolation settings. All additive with defaults; old settings.json stays valid. */
export interface IsolationSettings {
  prBackend: PrBackend;
  hostReview: HostReview;
}

/** One remote worker machine (a dumb per-lane executor reached over ssh). */
export interface WorkerConfig {
  /** Stable id, a lowercase slug; keys LaneInfo.workerId and the settings list. */
  id: string;
  label: string;
  /** ssh destination, [user@]host. Validated, passed as one argv element, never starting with "-". */
  dest: string;
  enabled: boolean;
  /** Lanes this worker may run at once (1-8). */
  maxLanes: number;
}

/** Worker ids and the ssh destination: no leading dash, no spaces, no shell metacharacters. */
export const WORKER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const WORKER_DEST_RE = /^(?!-)(?:[A-Za-z0-9_.-]+@)?(?!-)[A-Za-z0-9_.-]+$/;
export const WORKER_MAX_LANES = { min: 1, max: 8 } as const;

/** Why `value` is not a valid worker entry, or null. */
export function workerConfigProblem(value: unknown): string | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "a worker must be an object";
  const w = value as Record<string, unknown>;
  if (typeof w.id !== "string" || !WORKER_ID_RE.test(w.id)) return `worker id ${JSON.stringify(w.id ?? "")} must match ${WORKER_ID_RE}`;
  if (typeof w.dest !== "string" || !WORKER_DEST_RE.test(w.dest)) return `worker ${w.id}: dest ${JSON.stringify(w.dest ?? "")} must look like [user@]host`;
  if (typeof w.label !== "string" || !w.label.trim()) return `worker ${w.id}: label must be a non-empty string`;
  if (typeof w.enabled !== "boolean") return `worker ${w.id}: enabled must be true or false`;
  const n = w.maxLanes;
  if (typeof n !== "number" || !Number.isInteger(n) || n < WORKER_MAX_LANES.min || n > WORKER_MAX_LANES.max)
    return `worker ${w.id}: maxLanes must be an integer between ${WORKER_MAX_LANES.min} and ${WORKER_MAX_LANES.max}`;
  return null;
}

/** Check a whole workers list: each entry valid, ids unique. Returns the cleaned list or the errors. */
export function checkWorkers(value: unknown): { ok: true; value: WorkerConfig[] } | { ok: false; errors: string[] } {
  if (!Array.isArray(value)) return { ok: false, errors: ["workers must be a list"] };
  const errors: string[] = [];
  const seen = new Set<string>();
  const workers: WorkerConfig[] = [];
  for (const w of value) {
    const problem = workerConfigProblem(w);
    if (problem) { errors.push(problem); continue; }
    const c = w as WorkerConfig;
    if (seen.has(c.id)) { errors.push(`worker id ${JSON.stringify(c.id)} is used twice`); continue; }
    seen.add(c.id);
    workers.push({ id: c.id, label: c.label.trim(), dest: c.dest, enabled: c.enabled, maxLanes: c.maxLanes });
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: workers };
}

// ---- run settings ------------------------------------------------------------------------------------------
// Every limit that shapes how a run behaves lives here, globally, never on a graph or node.

/** Limits of one numeric run setting. */
export interface NumberSpec { default: number; min: number; max: number; unit?: string; label: string }

/** Every numeric run setting with its default and bounds (all integers). */
export const RUN_NUMBER_SPECS = {
  maxAttempts: { default: 10, min: 1, max: 100, label: "Max attempts per node" },
  raiseAfter: { default: 3, min: 1, max: 50, label: "Raise to the Architect after N failures" },
  loopBudget: { default: 10, min: 1, max: 100, label: "Stop a loop after N passes" },
  parallelCap: { default: 2, min: 1, max: 256, label: "Nodes running at once" },
  globalParallelCap: { default: 200, min: 1, max: 1000, label: "Nodes running at once (all graphs)" },
  checkTimeoutSec: { default: 600, min: 1, max: 3600, unit: "seconds", label: "Check command: timeout" },
  // subagents (a node's spawn_subagent call)
  subagentTimeoutSec: { default: 120, min: 5, max: 3600, unit: "seconds", label: "Subagent: timeout" },
  subagentMaxSteps: { default: 20, min: 1, max: 200, label: "Subagent: max steps" },
  // warm container lanes kept ready for the next node (0 = off)
  warmPoolSize: { default: 4, min: 0, max: 64, label: "Warm container lanes kept ready" },
  // file tools (confined read/list/search)
  readMaxBytes: { default: 50_000, min: 1_000, max: 5_000_000, unit: "bytes", label: "Read tool: max bytes per call" },
  readMaxLines: { default: 2000, min: 10, max: 100_000, label: "Read tool: max lines per call" },
  listMaxFiles: { default: 500, min: 10, max: 50_000, label: "List/glob: max files shown" },
  walkMaxFiles: { default: 20_000, min: 100, max: 1_000_000, label: "List/glob: max files walked" },
  searchMaxMatches: { default: 100, min: 5, max: 10_000, label: "Search: max matches" },
  searchMaxFileBytes: { default: 1_000_000, min: 1_000, max: 100_000_000, unit: "bytes", label: "Search: max file size" },
  searchMaxFiles: { default: 5000, min: 10, max: 500_000, label: "Search: max files scanned" },
  // inspect (the Architect's view of a run)
  reportMaxChars: { default: 40_000, min: 1_000, max: 1_000_000, unit: "chars", label: "Inspect: max report length" },
  failureChars: { default: 1_500, min: 100, max: 100_000, unit: "chars", label: "Inspect: failure text length" },
  summaryChars: { default: 800, min: 100, max: 100_000, unit: "chars", label: "Inspect: node summary length" },
  detailChars: { default: 8_000, min: 500, max: 500_000, unit: "chars", label: "Inspect: node detail length" },
  transcriptTextChars: { default: 1_500, min: 100, max: 100_000, unit: "chars", label: "Inspect: transcript entry length" },
  overviewMaxFiles: { default: 20, min: 1, max: 1000, label: "Inspect: files listed in the overview" },
  detailMaxFiles: { default: 200, min: 1, max: 10_000, label: "Inspect: files listed in a node detail" },
  // transcript items (what the timeline shows)
  reasoningChars: { default: 2000, min: 100, max: 100_000, unit: "chars", label: "Timeline: reasoning length" },
  toolOutputChars: { default: 6000, min: 100, max: 500_000, unit: "chars", label: "Timeline: tool output length" },
  toolResultChars: { default: 4000, min: 100, max: 500_000, unit: "chars", label: "Timeline: tool result length" },
  commandChars: { default: 2000, min: 100, max: 100_000, unit: "chars", label: "Timeline: shell command length" },
  diffSourceChars: { default: 300_000, min: 1_000, max: 10_000_000, unit: "chars", label: "Timeline: largest file diffed" },
  // browser verification (output.verify)
  verifyTimeoutSec: { default: 60, min: 5, max: 300, unit: "seconds", label: "Browser verify: capture timeout" },
  verifyKeepPerNode: { default: 10, min: 1, max: 100, label: "Browser verify: evidence kept per node" },
  // uploads (screenshots)
  uploadMaxBytes: { default: 8 * 1024 * 1024, min: 1024, max: 100 * 1024 * 1024, unit: "bytes", label: "Screenshot upload: max size" },
  maxAttachments: { default: 5, min: 1, max: 20, label: "Screenshots per Architect message" },
  // automations (per-automation daily fire cap; 0 blocks every fire as skipped-cap)
  automationMaxRunsPerDay: { default: 20, min: 0, max: 1000, label: "Automations: max fires per day per automation" },
  // repo steward (counts LLM scans, not deterministic scans; 0 = never run the LLM turn)
  stewardMaxScansPerDay: { default: 4, min: 0, max: 100, label: "Steward: max LLM scans per day per project" },
  stewardTimeoutSec: { default: 900, min: 60, max: 3600, unit: "seconds", label: "Steward: turn timeout" },
  // token budgets (graph totals across nodes; 0 = off, warn never pauses, stop pauses at settle boundaries)
  tokenWarnAt: { default: 0, min: 0, max: 1_000_000_000, unit: "tokens", label: "Tokens: warn at (whole graph)" },
  tokenStopAt: { default: 0, min: 0, max: 1_000_000_000, unit: "tokens", label: "Tokens: stop graph at (whole graph)" },
  // self-extending graphs (all guarded by their own boolean toggle; 0 disables a dimension even with the toggle on)
  maxReplansPerRun: { default: 12, min: 0, max: 100, label: "Auto-replans per run" },
  maxAddedNodesPerReplan: { default: 3, min: 0, max: 20, label: "Nodes added per replan" },
  maxAddedNodesPerRun: { default: 10, min: 0, max: 100, label: "Nodes added per run" },
  maxNodeProposalsPerNode: { default: 2, min: 0, max: 10, label: "Node proposals per node" },
  maxNodeProposalsPerRun: { default: 10, min: 0, max: 100, label: "Node proposals per run" },
  // remote workers: how many times a lost worker re-queues its lane before the node goes to the inbox
  workerLossMaxRequeues: { default: 3, min: 0, max: 20, label: "Workers: re-queue a lost lane at most N times" },
  // auto-pilot approval policies (off by default; hard cap per run, 0 = never auto-approve)
  autopilotMaxPerRun: { default: 10, min: 0, max: 1000, label: "Auto-pilot: max auto-approvals per run" },
} as const satisfies Record<string, NumberSpec>;

export type RunNumberKey = keyof typeof RUN_NUMBER_SPECS;
export const RUN_NUMBER_KEYS = Object.keys(RUN_NUMBER_SPECS) as RunNumberKey[];

export const DEFAULT_RESUME_DELAYS_MS: readonly number[] = [10_000, 30_000, 60_000, 120_000, 300_000];
export const DEFAULT_PUBLISHED_PORTS: readonly number[] = [3000, 3001, 4000, 4173, 5000, 5173, 8000, 8080, 8888];
/** Bounds of the list settings. */
export const RESUME_DELAYS_BOUNDS = { minCount: 1, maxCount: 20, min: 0, max: 3_600_000 } as const;
export const PUBLISHED_PORTS_BOUNDS = { maxCount: 50, min: 1024, max: 65535 } as const;
/** Bounds of the auto-pilot command allowlist: short whole commands, at most 20 distinct entries. */
export const AUTOPILOT_ALLOWLIST_BOUNDS = { maxCount: 20, maxLength: 200 } as const;

/** The global run settings. One object, one accessor (runSettings() on the server). */
export type RunSettings = { [K in RunNumberKey]: number } & {
  /** A merge into the base branch waits for the user in the inbox. */
  mergeNeedsApproval: boolean;
  /** The Architect may replan the remaining graph after a node completes. */
  replanOnDone: boolean;
  /** Agent nodes may propose new nodes (the Architect still adopts them). */
  allowNodeProposals: boolean;
  /** Admit new nodes through the server-wide scheduler. Off preserves legacy per-graph admission. */
  globalSchedulerEnabled: boolean;
  /** Delay before each automatic resume after a crash or rate limit; its length is the number of resumes. */
  resumeDelaysMs: number[];
  /** Container ports published to the host (127.0.0.1, random host port). */
  publishedPorts: number[];
  /** Run Postgres/Redis sidecars for graphs that declare services. Default false in PR1. */
  serviceSidecars: boolean;
  /** Auto-pilot approval policies master switch (off by default). */
  autopilotEnabled: boolean;
  /** Auto-approve a milestone merge once its checks passed and the reviewer approved. */
  autopilotMilestone: boolean;
  /** Whole commands: a held command is auto-approved only on an exact argv match (destructive commands never are). */
  autopilotAllowlist: string[];
};

export const RUN_SETTINGS_KEYS: readonly (keyof RunSettings)[] = [...RUN_NUMBER_KEYS, "mergeNeedsApproval", "replanOnDone", "allowNodeProposals", "globalSchedulerEnabled", "resumeDelaysMs", "publishedPorts", "serviceSidecars", "autopilotEnabled", "autopilotMilestone", "autopilotAllowlist"];

export function defaultRunSettings(): RunSettings {
  const out: Record<string, unknown> = {};
  for (const k of RUN_NUMBER_KEYS) out[k] = RUN_NUMBER_SPECS[k].default;
  out.mergeNeedsApproval = true;
  out.replanOnDone = false;
  out.allowNodeProposals = false;
  out.globalSchedulerEnabled = false;
  out.resumeDelaysMs = [...DEFAULT_RESUME_DELAYS_MS];
  out.publishedPorts = [...DEFAULT_PUBLISHED_PORTS];
  out.serviceSidecars = false;
  out.autopilotEnabled = false;
  out.autopilotMilestone = false;
  out.autopilotAllowlist = [];
  return out as unknown as RunSettings;
}

/** Run settings whose value is a boolean. */
export const RUN_BOOLEAN_KEYS: readonly (keyof RunSettings)[] = ["mergeNeedsApproval", "replanOnDone", "allowNodeProposals", "globalSchedulerEnabled", "autopilotEnabled", "autopilotMilestone"];

/** Why `value` is not a valid value of run setting `key`, or null. */
export function runSettingProblem(key: keyof RunSettings, value: unknown): string | null {
  if ((RUN_BOOLEAN_KEYS as readonly string[]).includes(key)) return typeof value === "boolean" ? null : `${key} must be true or false`;
  if (key === "serviceSidecars") return typeof value === "boolean" ? null : `${key} must be true or false`;
  if (key === "resumeDelaysMs") {
    const b = RESUME_DELAYS_BOUNDS;
    if (!Array.isArray(value) || value.length < b.minCount || value.length > b.maxCount || value.some((n) => !Number.isInteger(n) || n < b.min || n > b.max))
      return `${key} must be a list of ${b.minCount}..${b.maxCount} integers between ${b.min} and ${b.max} (milliseconds)`;
    return null;
  }
  if (key === "publishedPorts") {
    const b = PUBLISHED_PORTS_BOUNDS;
    if (!Array.isArray(value) || value.length > b.maxCount || value.some((n) => !Number.isInteger(n) || n < b.min || n > b.max) || new Set(value).size !== value.length)
      return `${key} must be a list of at most ${b.maxCount} distinct ports between ${b.min} and ${b.max}`;
    return null;
  }
  if (key === "autopilotAllowlist") {
    const b = AUTOPILOT_ALLOWLIST_BOUNDS;
    if (!Array.isArray(value) || value.length > b.maxCount
      || value.some((s) => typeof s !== "string" || !s.trim() || s.trim().length > b.maxLength || /[\u0000-\u001f\u007f]/.test(s))
      || new Set(value.map((s) => String(s).trim())).size !== value.length)
      return `${key} must be a list of at most ${b.maxCount} distinct non-empty strings of at most ${b.maxLength} characters`;
    return null;
  }
  const spec = (RUN_NUMBER_SPECS as Record<string, NumberSpec>)[key];
  if (!spec) return `unknown run setting "${key}"`;
  if (typeof value !== "number" || !Number.isInteger(value) || value < spec.min || value > spec.max)
    return `${key} must be an integer between ${spec.min} and ${spec.max}`;
  return null;
}

/**
 * Check a patch of run settings: unknown keys and out-of-bounds values are errors, `null` resets a key to its
 * default. Returns the cleaned patch (null values replaced by the default) or the errors.
 */
export function checkRunPatch(patch: unknown): { ok: true; value: Partial<RunSettings> } | { ok: false; errors: string[] } {
  if (typeof patch !== "object" || patch === null || Array.isArray(patch)) return { ok: false, errors: ["run must be an object"] };
  const defaults = defaultRunSettings() as unknown as Record<string, unknown>;
  const errors: string[] = [];
  const value: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(patch)) {
    if (!(RUN_SETTINGS_KEYS as readonly string[]).includes(k)) { errors.push(`unknown run setting "${k}"`); continue; }
    if (v === undefined) continue;
    if (v === null) { value[k] = defaults[k]; continue; }
    const problem = runSettingProblem(k as keyof RunSettings, v);
    if (problem) errors.push(problem); else value[k] = v;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: value as Partial<RunSettings> };
}

/** The model roles a user can pick. null = not set (automatic). */
export interface ModelSettings {
  architectModel: ModelRefString | null;
  defaultNodeModel: ModelRefString | null;
  titleModel: ModelRefString | null;
  subagentModel: ModelRefString | null;
  /** The vision judge of browser verification (falls back to the node, then the Architect model). */
  verifyModel: ModelRefString | null;
}
export type ModelRole = keyof ModelSettings;
export const MODEL_ROLES: readonly ModelRole[] = ["architectModel", "defaultNodeModel", "titleModel", "subagentModel", "verifyModel"];

/**
 * GET /settings. `effective` is what each role resolves to right now (null when no model is configured).
 * The isolation fields are optional on the wire so older servers (and test fakes) stay assignable;
 * the updated settings API always sends them, filled with the defaults from IsolationSettings.
 */
export type ProviderRefreshStatus = "ok" | "error" | "skipped" | "static";
export interface ProviderRefresh { id: string; name: string; status: ProviderRefreshStatus; added: string[]; removed: string[]; error?: string }
export interface ModelsRefreshResult { refreshedAt: string; providers: ProviderRefresh[] }

export interface SettingsView extends ModelSettings, Partial<IsolationSettings> {
  defaultNodeRuntime?: RuntimeId;
  modelsRefreshedAt: string | null;
  effective: ModelSettings;
  /** Whether Podman is installed and usable (see GET /podman/status). */
  podmanAvailable?: boolean;
  /** True when at least one model of a configured provider exists. */
  ready: boolean;
  customEndpoints: CustomEndpoint[];
  /** The global run settings with defaults filled in. */
  run?: RunSettings;
  /** Configured remote workers (empty/absent = local only). */
  workers?: WorkerConfig[];
}

/** Body of PUT /settings. null clears a role, undefined leaves it. */
export interface SettingsPatch extends Partial<IsolationSettings> {
  defaultNodeRuntime?: RuntimeId | null;
  /** Partial run settings; null on a key resets it to its default. */
  run?: { [K in keyof RunSettings]?: RunSettings[K] | null };
  /** The whole workers list (absent leaves it untouched). */
  workers?: WorkerConfig[];
  architectModel?: ModelRefString | null;
  defaultNodeModel?: ModelRefString | null;
  titleModel?: ModelRefString | null;
  subagentModel?: ModelRefString | null;
  verifyModel?: ModelRefString | null;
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

/** Health of one provider account slot, as GET /providers reports it. */
export type AccountHealth = "ok" | "cooling" | "auth" | "quota";

/** Non-secret metadata of one provider account slot, kept in settings.json. */
export interface ProviderAccountMeta {
  /** Public slot id: the bare provider id for the primary, `provider~<12 hex>` for extras. */
  slot: string;
  label: string;
  enabled: boolean;
  createdAt: string;
}

/** One credential slot of a provider. The primary slot keeps the bare provider id; extras are `provider~<12 hex>`. */
export interface AccountStatus {
  slot: string;
  label: string;
  authType?: "oauth" | "api_key";
  /** Where the credential comes from: "stored credential", "OAuth", an env var name, ... */
  source?: string;
  configured: boolean;
  enabled: boolean;
  health: AccountHealth;
  /** ISO timestamp while cooling down. */
  cooldownUntil?: string;
  /** The failure kind that last affected this account. */
  lastErrorKind?: "auth" | "quota" | "rate";
  /** ISO timestamp of the last turn that used this account. */
  lastUsedAt?: string;
  isPrimary: boolean;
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
  /** Credential slots of this provider (multi-account pool). */
  accounts?: AccountStatus[];
  /** Pool summary: accounts currently healthy out of the total. */
  pool?: { healthy: number; total: number };
}

export type LoginType = "oauth" | "api_key";

/** Body of PUT /providers/:id/key. */
export interface KeyInput { key: string }

/** GET /settings/webhook. The URL itself is never returned; presence of a stored URL means enabled. */
export interface WebhookStatus { webhookConfigured: boolean }

/** Body of PUT /settings/webhook. `webhookUrl: null` clears the stored URL. */
export interface WebhookInput { webhookUrl: string | null }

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

/** POST /endpoints/probe. `endpointId` must name a custom endpoint: it reuses that endpoint's stored key (when no apiKey is given) and probes its stored baseUrl/api; a body baseUrl/api, when given, must match the stored ones. */
export interface ProbeInput { baseUrl?: string; apiKey?: string; api?: EndpointApi; endpointId?: string }
export interface DetectedCapabilitiesView { images?: boolean; contextWindow?: number; maxTokens?: number; reasoning?: boolean; name?: string }
export interface ProbeResult { models: string[]; details?: Record<string, DetectedCapabilitiesView> }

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
