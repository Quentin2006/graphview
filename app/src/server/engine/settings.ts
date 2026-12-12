import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { CredentialStore, Models } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
  HOST_REVIEWS, MODEL_ROLES, PR_BACKENDS, RUN_SETTINGS_KEYS, checkRunPatch, checkWorkers, defaultRunSettings, runSettingProblem, slugify,
  type EndpointConfig, type EndpointInput, type EndpointPatch, type HostReview, type ModelRole, type ModelSettings, type PrBackend, type ProviderAccountMeta,
  type RunSettings, type WorkerConfig,
} from "../../shared/settings.ts";
import { checkEndpointConfig, checkEndpointId, registerEndpoint, unregisterEndpoint, isBuiltinProvider } from "./providers.ts";
import { isSlotOf, providerOfSlot } from "./credentials.ts";
import { resetSlotHealth } from "./pool.ts";
import { settingsPath } from "./paths.ts";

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

/** Providers the subagent default prefers, in order. */
const SAVANT_PROVIDERS = ["opencode-go", "opencode"] as const;

/**
 * The Savant model to default subagents to: the first available model matching /savant/i, preferring
 * opencode-go/opencode over any other provider. undefined when the catalog has none (the exact ref is
 * install-specific, so it is discovered, never hard-coded).
 */
export async function savantModel(models: Models): Promise<ModelRef | undefined> {
  const available = await models.getAvailable().catch(() => []);
  const rank = (id: string) => { const i = (SAVANT_PROVIDERS as readonly string[]).indexOf(id); return i < 0 ? SAVANT_PROVIDERS.length : i; };
  const hit = available
    .map((m, i) => ({ m, i }))
    .filter(({ m }) => /savant/i.test(m.id) || /savant/i.test(m.name ?? ""))
    .sort((a, b) => rank(a.m.provider) - rank(b.m.provider) || a.i - b.i)[0]?.m;
  return hit ? { provider: hit.provider, modelId: hit.id } : undefined;
}

export const formatModel = (m: ModelRef) => `${m.provider}/${m.modelId}`;export function parseModel(s: string): ModelRef {
  const i = s.indexOf("/");
  if (i <= 0 || i === s.length - 1) throw new Error(`model "${s}" must look like provider/modelId`);
  const provider = s.slice(0, i).trim();
  const modelId = s.slice(i + 1).trim();
  // Whitespace inside a part is never valid: it makes the provider unknown and hides a bad ref.
  if (!provider || !modelId || /\s/.test(provider) || /\s/.test(modelId)) {
    throw new Error(`model "${s}" must look like provider/modelId without spaces`);
  }
  return { provider, modelId };
}

/** Bad input to the settings service; `errors` go to the client as {errors}. */
export class SettingsError extends Error {
  readonly errors: string[];
  readonly status: 400 | 404 | 409;
  constructor(errors: string[] | string, status: 400 | 404 | 409 = 400) {
    const list = Array.isArray(errors) ? errors : [errors];
    super(list.join("; "));
    this.errors = list;
    this.status = status;
  }
}

export const NO_MODEL_MESSAGE = "no model configured: open Settings";

/** What settings.json holds (the legacy `defaultModel` is migrated away on load). */
export interface Settings {
  /** A single ref, or an ordered fallback chain (A3). */
  architectModel?: string | string[];
  defaultNodeModel?: string | string[];
  titleModel?: string;
  subagentModel?: string;
  verifyModel?: string;
  customEndpoints: EndpointConfig[];
  /** PR backend for the single graph PR; old settings.json files default to "auto". */
  prBackend?: PrBackend;
  /** Host-gate review mode; old settings.json files default to "ask". */
  hostReview?: HostReview;
  /** Remote worker machines; absent/empty = local only (today's behaviour). */
  workers?: WorkerConfig[];
  /** Overrides of the global run settings; a missing key means the default. */
  run?: Partial<RunSettings>;
  /** Non-secret metadata of provider accounts (labels, enabled); credentials live in credentials.json. */
  providerAccounts?: Record<string, ProviderAccountMeta[]>;
}

/** Defaults applied when reading old settings.json or writing the settings API view. */
export const ISOLATION_DEFAULTS = {
  prBackend: "auto" as PrBackend,
  hostReview: "ask" as HostReview,
};

// ---- run settings: one global, live copy ---------------------------------------------------------------------
let currentRun: RunSettings | undefined;

/** Defaults overlaid with the stored overrides. */
export function mergeRunSettings(overrides: Partial<RunSettings> | undefined): RunSettings {
  const out = defaultRunSettings();
  if (overrides) Object.assign(out, structuredClone(overrides));
  return out;
}

/** Freeze a settings object (and its lists) so a reader can never change what every run-time limit sees. */
function frozenRunSettings(settings: RunSettings): RunSettings {
  for (const value of Object.values(settings)) if (Array.isArray(value)) Object.freeze(value);
  return Object.freeze(settings);
}

/** Publish the settings every run-time limit reads. Called by SettingsService when it loads or changes them. */
export function setRunSettings(overrides: Partial<RunSettings> | undefined): void {
  currentRun = frozenRunSettings(mergeRunSettings(overrides));
}

/**
 * The current run settings: one shared, frozen object, never a copy. Read this at USE time, not at import time: the
 * user can change the values while the server runs. Before a SettingsService exists it reads settings.json once,
 * falling back to defaults. Callers that need to change values use setRunSettings() or mergeRunSettings().
 */
export function runSettings(): RunSettings {
  if (!currentRun) {
    let overrides: Partial<RunSettings> | undefined;
    try { overrides = parseSettings(readFileSync(settingsPath(), "utf8")).settings.run; } catch { /* no file or unreadable: defaults */ }
    currentRun = frozenRunSettings(mergeRunSettings(overrides));
  }
  return currentRun;
}

/** Forget the cached run settings so the next runSettings() rereads settings.json (tests). */
export function resetRunSettings(): void { currentRun = undefined; }

/** API keys: one line, no control characters, sane length. */
export function checkApiKey(value: unknown): string {
  if (typeof value !== "string") throw new SettingsError("key must be a string");
  const key = value.trim();
  if (!key) throw new SettingsError("key must not be empty");
  if (key.length > 4096) throw new SettingsError("key is too long");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(key)) throw new SettingsError("key must be a single line");
  return key;
}

const WELL_FORMED = (s: unknown): s is string => {
  if (typeof s !== "string") return false;
  try { parseModel(s); return true; } catch { return false; }
};

/** Account labels are owner-entered text shown in the UI and in one resume note: trimmed, short, one line. */
export const MAX_ACCOUNT_LABEL = 40;

export function checkAccountLabel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const label = value.trim();
  if (!label || label.length > MAX_ACCOUNT_LABEL) return undefined;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(label)) return undefined;
  return label;
}

/**
 * Tolerant parse of settings.json's providerAccounts: invalid entries are dropped with a warning,
 * duplicate slots keep the first, and no secret ever lives here.
 */
export function parseProviderAccounts(raw: unknown): Record<string, ProviderAccountMeta[]> {
  const out: Record<string, ProviderAccountMeta[]> = {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    console.warn("[graphview] ignoring providerAccounts in settings.json: must be an object");
    return out;
  }
  for (const [provider, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!provider || providerOfSlot(provider) !== provider) {
      console.warn(`[graphview] ignoring providerAccounts entry for invalid provider "${provider}"`);
      continue;
    }
    if (!Array.isArray(list)) {
      console.warn(`[graphview] ignoring providerAccounts for "${provider}": must be an array`);
      continue;
    }
    const seen = new Set<string>();
    const accounts: ProviderAccountMeta[] = [];
    for (const item of list) {
      if (typeof item !== "object" || item === null || Array.isArray(item)) { console.warn(`[graphview] ignoring an invalid account of "${provider}"`); continue; }
      const e = item as Record<string, unknown>;
      const slot = e.slot;
      const label = checkAccountLabel(e.label);
      const createdAt = typeof e.createdAt === "string" && Number.isFinite(Date.parse(e.createdAt)) ? e.createdAt : undefined;
      if (typeof slot !== "string" || !isSlotOf(provider, slot) || seen.has(slot) || !label || createdAt === undefined) {
        console.warn(`[graphview] ignoring an invalid account of "${provider}"`);
        continue;
      }
      seen.add(slot);
      accounts.push({ slot, label, enabled: e.enabled !== false, createdAt });
    }
    if (accounts.length) out[provider] = accounts;
  }
  return out;
}

/** Parse settings.json text, tolerating the legacy {"defaultModel": "provider/id"} shape. Returns whether it migrated. */
export function parseSettings(text: string): { settings: Settings; migrated: boolean; raw: Record<string, unknown> } {
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("settings.json must be a JSON object");
  const settings: Settings = { customEndpoints: [] };
  for (const role of MODEL_ROLES) {
    const v = raw[role];
    // The Architect and default-node roles may hold a fallback chain (A3); keep its well-formed entries.
    if ((role === "architectModel" || role === "defaultNodeModel") && Array.isArray(v)) {
      const chain = v.filter(WELL_FORMED);
      if (chain.length) settings[role] = chain as string[];
    } else if (WELL_FORMED(v)) settings[role] = v as string;
  }
  let migrated = false;
  if ("defaultModel" in raw) {
    migrated = true;
    if (WELL_FORMED(raw.defaultModel)) {
      settings.architectModel ??= raw.defaultModel;
      settings.defaultNodeModel ??= raw.defaultModel;
    }
  }
  // Additive isolation settings: ignore bad values with a warning so old settings stay readable.
  if (typeof raw.prBackend === "string" && (PR_BACKENDS as readonly string[]).includes(raw.prBackend))
    settings.prBackend = raw.prBackend as PrBackend;
  else if (raw.prBackend !== undefined) console.warn(`[graphview] ignoring invalid prBackend in settings.json: ${String(raw.prBackend)}`);
  if (typeof raw.hostReview === "string" && (HOST_REVIEWS as readonly string[]).includes(raw.hostReview))
    settings.hostReview = raw.hostReview as HostReview;
  else if (raw.hostReview !== undefined) console.warn(`[graphview] ignoring invalid hostReview in settings.json: ${String(raw.hostReview)}`);
  // Workers are additive: a bad entry is dropped with a warning, never blocks startup.
  if (raw.workers !== undefined) {
    const checked = checkWorkers(raw.workers);
    if (!checked.ok) console.warn(`[graphview] ignoring workers in settings.json: ${checked.errors.join("; ")}`);
    else if (checked.value.length) settings.workers = checked.value;
  }
  // reviewRounds and reviewModel were removed: silently ignored (and not written back).
  if (typeof raw.run === "object" && raw.run !== null && !Array.isArray(raw.run)) {
    const run: Record<string, unknown> = {};
    for (const key of RUN_SETTINGS_KEYS) {
      const v = (raw.run as Record<string, unknown>)[key];
      if (v === undefined) continue;
      const problem = runSettingProblem(key, v);
      if (problem) console.warn(`[graphview] ignoring run setting in settings.json: ${problem}`);
      else run[key] = v;
    }
    if (Object.keys(run).length) settings.run = run as Partial<RunSettings>;
  }
  if (raw.providerAccounts !== undefined) {
    const accounts = parseProviderAccounts(raw.providerAccounts);
    if (Object.keys(accounts).length) settings.providerAccounts = accounts;
  }
  if (Array.isArray(raw.customEndpoints)) {
    const seen = new Set<string>();
    for (const e of raw.customEndpoints) {
      const checked = checkEndpointConfig(e);
      if (!checked.ok) { console.warn(`[graphview] ignoring a custom endpoint in settings.json: ${checked.errors.join("; ")}`); continue; }
      if (seen.has(checked.value.id)) continue;
      seen.add(checked.value.id);
      settings.customEndpoints.push(checked.value);
    }
  }
  return { settings, migrated, raw };
}

export interface SettingsServiceOptions {
  models: MutableModels;
  store: CredentialStore;
  /** Defaults to ~/.config/graphview/settings.json (settingsPath()). */
  path?: string;
}

/**
 * Runtime settings: ~/.config/graphview/settings.json (written atomically, no secrets in it) plus the live
 * custom-endpoint providers in `models`. Mutations are serialized; reads are served from memory.
 */
export class SettingsService {
  readonly path: string;
  readonly #models: MutableModels;
  readonly #store: CredentialStore;
  #data: Settings = { customEndpoints: [] };
  #chain: Promise<unknown> = Promise.resolve();
  #runSettingsListeners = new Set<() => void>();

  constructor({ models, store, path = settingsPath() }: SettingsServiceOptions) {
    this.#models = models;
    this.#store = store;
    this.path = path;
    let text: string | undefined;
    try {
      text = readFileSync(path, "utf8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`cannot read ${path}: ${(e as Error).message}`);
    }
    if (text !== undefined) {
      let parsed: ReturnType<typeof parseSettings>;
      try { parsed = parseSettings(text); } catch (e) { throw new Error(`cannot read ${path}: ${(e as Error).message}`); }
      this.#data = parsed.settings;
      if (parsed.migrated || "reviewRounds" in parsed.raw || "reviewModel" in parsed.raw) { try { this.#write(); } catch {} }
    }
    setRunSettings(this.#data.run);
  }

  /** A copy of the current settings. */
  get(): Settings {
    return structuredClone(this.#data);
  }

  /** Subscribe to live run-setting changes (for server-wide admission wakeups). */
  onRunSettingsChanged(listener: () => void): () => void {
    this.#runSettingsListeners.add(listener);
    return () => this.#runSettingsListeners.delete(listener);
  }

  endpoint(id: string): EndpointConfig | undefined {
    const e = this.#data.customEndpoints.find((x) => x.id === id);
    return e ? structuredClone(e) : undefined;
  }

  /** Whether an api key for the endpoint is stored in any account slot (never the key itself). */
  async hasKey(id: string): Promise<boolean> {
    const list = await this.#store.list().catch(() => []);
    for (const { providerId } of list) {
      if (!isSlotOf(id, providerId)) continue;
      const c = await this.#store.read(providerId).catch(() => undefined);
      if (c?.type === "api_key" && c.key) return true;
    }
    return false;
  }

  /** Non-secret account metadata by provider (labels, enabled flags). */
  accounts(): Record<string, ProviderAccountMeta[]> {
    return structuredClone(this.#data.providerAccounts ?? {});
  }

  /** Persist one provider's account metadata (serialized with every other settings write). */
  saveAccounts(provider: string, accounts: ProviderAccountMeta[]): Promise<void> {
    return this.#serial(async () => {
      const all = { ...this.#data.providerAccounts };
      if (accounts.length) all[provider] = accounts; else delete all[provider];
      const next: Settings = { ...this.#data };
      if (Object.keys(all).length) next.providerAccounts = all; else delete next.providerAccounts;
      const prev = this.#data;
      this.#data = next;
      try { this.#write(); } catch (e) { this.#data = prev; throw e; }
    });
  }

  #write(): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, `${JSON.stringify(this.#data, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#chain.then(fn);
    this.#chain = run.catch(() => undefined);
    return run;
  }

  /** A well-formed ref; when its provider is known the model must exist. Returns the normalized string. */
  validateModel(value: unknown): string {
    if (typeof value !== "string") throw new SettingsError("a model must be a string like provider/modelId");
    let ref: ModelRef;
    try { ref = parseModel(value.trim()); } catch (e) { throw new SettingsError((e as Error).message); }
    if (this.#models.getProvider(ref.provider) && !this.#models.getModel(ref.provider, ref.modelId)) {
      throw new SettingsError(`provider "${ref.provider}" has no model "${ref.modelId}"`);
    }
    return formatModel(ref);
  }

  /** A ref or an ordered fallback chain (A3, Architect/default-node roles only): validated refs, deduped. */
  validateModelChain(value: unknown): string | string[] {
    if (Array.isArray(value)) {
      if (!value.length || value.length > 8) throw new SettingsError("a model chain must have 1-8 models");
      const chain = [...new Set(value.map((v) => this.validateModel(v)))];
      return chain.length === 1 ? chain[0]! : chain;
    }
    return this.validateModel(value);
  }

  /**
   * Change the model roles, isolation and run settings. null clears a role (or resets a run setting to its default);
   * undefined leaves a field untouched.
   */
  update(patch: Partial<Record<ModelRole, string | string[] | null>> & Partial<{
    prBackend: PrBackend; hostReview: HostReview; workers: WorkerConfig[]; run: { [K in keyof RunSettings]?: RunSettings[K] | null };
  }>): Promise<Settings> {
    return this.#serial(async () => {
      const next: Settings = { ...this.#data };
      const errors: string[] = [];
      for (const role of MODEL_ROLES) {
        const v = patch[role];
        if (v === undefined) continue;
        if (v === null || v === "" || (Array.isArray(v) && !v.length)) { delete next[role]; continue; }
        try {
          (next as Record<ModelRole, string | string[] | undefined>)[role] = role === "architectModel" || role === "defaultNodeModel"
            ? this.validateModelChain(v) : this.validateModel(v);
        } catch (e) { errors.push(`${role}: ${(e as Error).message}`); }
      }
      if (patch.prBackend !== undefined) {
        if ((PR_BACKENDS as readonly string[]).includes(patch.prBackend)) next.prBackend = patch.prBackend;
        else errors.push("prBackend must be auto, github or local");
      }
      if (patch.hostReview !== undefined) {
        if ((HOST_REVIEWS as readonly string[]).includes(patch.hostReview)) next.hostReview = patch.hostReview;
        else errors.push("hostReview must be ask or auto");
      }
      if (patch.workers !== undefined) {
        const checked = checkWorkers(patch.workers);
        if (!checked.ok) errors.push(...checked.errors);
        else if (checked.value.length) next.workers = checked.value; else delete next.workers;
      }
      if (patch.run !== undefined) {
        const checked = checkRunPatch(patch.run);
        if (!checked.ok) errors.push(...checked.errors);
        else {
          const defaults = defaultRunSettings() as unknown as Record<string, unknown>;
          const run: Record<string, unknown> = { ...next.run };
          for (const [k, v] of Object.entries(checked.value)) {
            // A value equal to the default is not stored: the default may change in a later version.
            if (JSON.stringify(v) === JSON.stringify(defaults[k])) delete run[k]; else run[k] = v;
          }
          if (Object.keys(run).length) next.run = run as Partial<RunSettings>; else delete next.run;
        }
      }
      if (errors.length) throw new SettingsError(errors);
      const prev = this.#data;
      this.#data = next;
      try { this.#write(); } catch (e) { this.#data = prev; throw e; }
      setRunSettings(next.run);
      for (const listener of this.#runSettingsListeners) {
        try { listener(); } catch { /* a listener must not fail a persisted settings update */ }
      }
      return this.get();
    });
  }

  /** Isolation settings with defaults filled in, for GET /settings. */
  isolation(): { prBackend: PrBackend; hostReview: HostReview } {
    return {
      prBackend: this.#data.prBackend ?? ISOLATION_DEFAULTS.prBackend,
      hostReview: this.#data.hostReview ?? ISOLATION_DEFAULTS.hostReview,
    };
  }

  /** The run settings with defaults filled in, for GET /settings. */
  run(): RunSettings { return mergeRunSettings(this.#data.run); }

  /** Configured remote workers (empty = local only). */
  workers(): WorkerConfig[] { return structuredClone(this.#data.workers ?? []); }

  // ------------------------------------------------------------ custom endpoints

  #idTaken(id: string): boolean {
    return !!this.#models.getProvider(id) || this.#data.customEndpoints.some((e) => e.id === id);
  }

  #freeId(name: string): string {
    const base = slugify(name);
    let id = base;
    for (let n = 2; this.#idTaken(id) || !checkEndpointId(id).ok; n++) {
      id = `${base.slice(0, 36)}-${n}`;
      if (n > 500) throw new SettingsError("could not derive a free endpoint id; pass one");
    }
    return id;
  }

  /** Drop references to models of `endpointId` that are not in `keep` (all of them when omitted). */
  #clearRefs(next: Settings, endpointId: string, keep?: Set<string>): void {
    for (const role of MODEL_ROLES) {
      const v = next[role];
      const refs = Array.isArray(v) ? v : v ? [v] : [];
      const kept = refs.filter((r) => !r.startsWith(`${endpointId}/`) || (keep?.has(r.slice(endpointId.length + 1)) ?? false));
      if (kept.length === refs.length) continue;
      if (!kept.length) delete next[role];
      else (next as Record<ModelRole, string | string[] | undefined>)[role] = kept.length === 1 && !Array.isArray(v) ? kept[0] : kept;
    }
  }

  async #putKey(id: string, key: string): Promise<void> {
    await this.#store.modify(id, async () => ({ type: "api_key", key }));
    // A replaced key invalidates the old key's failures: never keep a slot excluded after a new key is stored.
    resetSlotHealth(this.#models, id);
  }

  addEndpoint(input: EndpointInput & Record<string, unknown>): Promise<EndpointConfig> {
    return this.#serial(async () => {
      if (typeof input !== "object" || input === null) throw new SettingsError("body must be an object");
      const key = input.apiKey === undefined || input.apiKey === null || input.apiKey === "" ? undefined : checkApiKey(input.apiKey);
      const id = input.id === undefined || input.id === null || input.id === ""
        ? this.#freeId(typeof input.name === "string" ? input.name : "endpoint")
        : input.id;
      const checked = checkEndpointConfig({ ...input, id });
      if (!checked.ok) throw new SettingsError(checked.errors);
      const ep = checked.value;
      if (this.#idTaken(ep.id)) throw new SettingsError(`an endpoint or provider with id "${ep.id}" already exists`, 409);
      if (key) await this.#putKey(ep.id, key);
      const prev = this.#data;
      this.#data = { ...prev, customEndpoints: [...prev.customEndpoints, ep] };
      try { this.#write(); } catch (e) {
        this.#data = prev;
        if (key) await this.#store.delete(ep.id).catch(() => {});
        throw e;
      }
      registerEndpoint(this.#models, ep);
      return structuredClone(ep);
    });
  }

  updateEndpoint(id: string, patch: EndpointPatch & Record<string, unknown>): Promise<EndpointConfig> {
    return this.#serial(() => this.#updateEndpoint(id, patch));
  }

  /** Serialize discovery with edits so refresh never overwrites intervening user changes. */
  appendEndpointModels(id: string, candidates: import("../../shared/settings.ts").EndpointModel[], expected: Pick<EndpointConfig, "baseUrl" | "api">): Promise<string[]> {
    return this.#serial(async () => {
      const old = this.#data.customEndpoints.find((ep) => ep.id === id);
      if (!old || old.baseUrl !== expected.baseUrl || old.api !== expected.api) throw new SettingsError("endpoint changed during refresh");
      const seen = new Set(old.models.map((model) => model.id));
      const extra = candidates.filter((model) => {
        if (seen.has(model.id)) return false;
        seen.add(model.id);
        return true;
      }).slice(0, Math.max(0, 500 - old.models.length));
      if (extra.length) await this.#updateEndpoint(id, { models: [...old.models, ...extra] });
      return extra.map((model) => model.id);
    });
  }

  async #updateEndpoint(id: string, patch: EndpointPatch & Record<string, unknown>): Promise<EndpointConfig> {
    const old = this.#data.customEndpoints.find((e) => e.id === id);
    if (!old) throw new SettingsError(`no such endpoint "${id}"`, 404);
    if (typeof patch !== "object" || patch === null) throw new SettingsError("body must be an object");
    const key = patch.apiKey === undefined || patch.apiKey === null ? undefined : checkApiKey(patch.apiKey);
    const merged: Record<string, unknown> = { ...old };
    for (const f of ["name", "baseUrl", "api", "keyless", "models"] as const) if (patch[f] !== undefined) merged[f] = patch[f];
    merged.id = id;
    const checked = checkEndpointConfig(merged);
    if (!checked.ok) throw new SettingsError(checked.errors);
    const ep = checked.value;
    const next: Settings = { ...this.#data, customEndpoints: this.#data.customEndpoints.map((e) => (e.id === id ? ep : e)) };
    this.#clearRefs(next, id, new Set(ep.models.map((m) => m.id)));
    // Settings first: a failed #write must not leave a changed/deleted credential behind an unchanged endpoint.
    // A failed credential write rolls the settings back instead.
    const prev = this.#data;
    this.#data = next;
    try { this.#write(); } catch (e) { this.#data = prev; throw e; }
    try {
      if (key) await this.#putKey(id, key);
      else if (patch.apiKey === null) await this.#store.delete(id);
    } catch (e) {
      this.#data = prev;
      try { this.#write(); } catch { /* best effort: the credential error is the one to surface */ }
      throw e;
    }
    registerEndpoint(this.#models, ep);
    return structuredClone(ep);
  }

  removeEndpoint(id: string): Promise<void> {
    return this.#serial(async () => {
      if (!this.#data.customEndpoints.some((e) => e.id === id)) throw new SettingsError(`no such endpoint "${id}"`, 404);
      const providerAccounts = { ...this.#data.providerAccounts };
      delete providerAccounts[id];
      const next: Settings = { ...this.#data, customEndpoints: this.#data.customEndpoints.filter((e) => e.id !== id) };
      if (Object.keys(providerAccounts).length) next.providerAccounts = providerAccounts; else delete next.providerAccounts;
      this.#clearRefs(next, id);
      const prev = this.#data;
      this.#data = next;
      try { this.#write(); } catch (e) { this.#data = prev; throw e; }
      if (!isBuiltinProvider(id)) unregisterEndpoint(this.#models, id);
      // Every account slot of the endpoint is gone with it, not just the primary.
      const list = await this.#store.list().catch(() => []);
      for (const { providerId } of list) if (isSlotOf(id, providerId)) await this.#store.delete(providerId).catch(() => {});
    });
  }

  // ------------------------------------------------------------ resolution

  /** A saved ref is usable unless its provider is known and no longer has that model. */
  #usable(ref: ModelRef): boolean {
    return !this.#models.getProvider(ref.provider) || !!this.#models.getModel(ref.provider, ref.modelId);
  }

  /**
   * explicit setting (roles in `order`) -> newest Claude Sonnet if anthropic is configured
   * -> first available model of any configured provider -> throw.
   */
  async #resolve(order: readonly ModelRole[]): Promise<ModelRef> {
    for (const role of order) {
      const s = this.#data[role];
      for (const one of Array.isArray(s) ? s : s ? [s] : []) {
        const ref = parseModel(one);
        if (this.#usable(ref)) return ref;
      }
    }
    const sonnet = newestSonnet(this.#models);
    if (sonnet && (await this.#models.checkAuth("anthropic").catch(() => undefined))) return { provider: "anthropic", modelId: sonnet };
    const first = (await this.#models.getAvailable().catch(() => []))[0];
    if (first) return { provider: first.provider, modelId: first.id };
    throw new Error(NO_MODEL_MESSAGE);
  }

  /** The fallback chain (A3) for a role order: every usable explicit ref, deduped, in order. */
  async #resolveChain(order: readonly ModelRole[]): Promise<ModelRef[]> {
    const chain: ModelRef[] = [];
    const seen = new Set<string>();
    for (const role of order) {
      const s = this.#data[role];
      for (const one of Array.isArray(s) ? s : s ? [s] : []) {
        const ref = parseModel(one);
        if (!this.#usable(ref) || seen.has(formatModel(ref))) continue;
        seen.add(formatModel(ref));
        chain.push(ref);
      }
    }
    return chain.length ? chain : [await this.#resolve(order)];
  }

  resolveArchitectModel(): Promise<ModelRef> { return this.#resolve(["architectModel", "defaultNodeModel"]); }
  resolveNodeModel(): Promise<ModelRef> { return this.#resolve(["defaultNodeModel", "architectModel"]); }
  /** Ordered fallback chains (A3); the single-model resolvers above return their first entry. */
  resolveArchitectModels(): Promise<ModelRef[]> { return this.#resolveChain(["architectModel", "defaultNodeModel"]); }
  resolveNodeModels(): Promise<ModelRef[]> { return this.#resolveChain(["defaultNodeModel", "architectModel"]); }
  resolveTitleModel(): Promise<ModelRef> { return this.#resolve(["titleModel", "defaultNodeModel", "architectModel"]); }
  /** The browser-verify judge: its own role, then the node model, then the Architect model. */
  resolveVerifyModel(): Promise<ModelRef> { return this.#resolve(["verifyModel", "defaultNodeModel", "architectModel"]); }

  /**
   * The model a spawned subagent uses: the explicit subagent role if usable -> the catalog's Savant ->
   * the parent node's model -> the node model chain. A missing Savant merely falls through; it never
   * fails a spawn that the node chain could serve.
   */
  async resolveSubagentModel(parentFallback?: ModelRef): Promise<ModelRef> {
    const explicit = this.#data.subagentModel;
    if (explicit) {
      const ref = parseModel(explicit);
      if (this.#usable(ref)) return ref;
    }
    const savant = await savantModel(this.#models);
    if (savant) return savant;
    if (parentFallback && this.#usable(parentFallback)) return parentFallback;
    return this.#resolve(["subagentModel", "defaultNodeModel", "architectModel"]);
  }

  /** What each role resolves to right now; null when nothing is configured. */
  async effective(): Promise<ModelSettings> {
    const one = async (f: () => Promise<ModelRef>) => { try { return formatModel(await f()); } catch { return null; } };
    return {
      architectModel: await one(() => this.resolveArchitectModel()),
      defaultNodeModel: await one(() => this.resolveNodeModel()),
      titleModel: await one(() => this.resolveTitleModel()),
      subagentModel: await one(() => this.resolveSubagentModel()),
      verifyModel: await one(() => this.resolveVerifyModel()),
    };
  }
}
