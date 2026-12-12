// Provider-account pool (design H8): pure selection/health state, the slot registry, and the
// PooledModels facade the engine talks to. The pure part has no I/O; the registry owns instances.
import type {
  AnyModel, Api, ApiKeyAuth, AssistantImages, AssistantMessage, AssistantMessageEventStream, AuthCheck, AuthInteraction,
  AuthOperationOptions, AuthResult, AuthType, ClassifierApi, ClassifierContext, ClassifierModel,
  ClassifierResult, Context, Credential, CredentialStore, DeferredHandle, ImageApi, ImageModel, ImagesContext,
  LoginOptions, Model, ModelType, ModelTypeMap, Models, ModelsApiStreamOptions,
  ModelsClassifierOptions, ModelsDeferredCancelOptions, ModelsDeferredFetchOptions, ModelsImagesOptions,
  ModelsRefreshOptions, ModelsRefreshResult, ModelsSimpleStreamOptions, Provider, ProviderAuth,
} from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import type { AccountHealth, ProviderAccountMeta } from "../../shared/settings.ts";
import { isSlotOf, providerOfSlot } from "./credentials.ts";
import { classifyAccountFailure, parseRetryAfterMs, type AccountFailure } from "./model-errors.ts";

/** One provider account's in-memory pool state. Times are epoch ms; 0 means "never" / "none". */
export interface AccountPoolState {
  /** Public slot id: the bare provider id for the primary, `provider~<12 hex>` for extras. */
  slot: string;
  lastUsedAt: number;
  inFlight: number;
  consecutiveFailures: number;
  cooldownUntil: number;
  authFailed: boolean;
  quotaExhausted: boolean;
  lastErrorKind?: AccountFailure;
}

/** What the pool must know about a slot besides its health. */
export interface AccountAvailability {
  enabled: boolean;
  hasCredential: boolean;
}

export const MAX_ACCOUNTS_PER_PROVIDER = 10;
export const COOLDOWN_BASE_MS = 60_000;
export const COOLDOWN_MAX_MS = 15 * 60_000;
/** Session stickiness is best-effort: only the most recent sessions are remembered. */
export const STICKY_SESSIONS_MAX = 1_000;

export function newAccountState(slot: string): AccountPoolState {
  return { slot, lastUsedAt: 0, inFlight: 0, consecutiveFailures: 0, cooldownUntil: 0, authFailed: false, quotaExhausted: false };
}

export function accountHealth(state: AccountPoolState, now: number): AccountHealth {
  if (state.authFailed) return "auth";
  if (state.quotaExhausted) return "quota";
  if (state.cooldownUntil > now) return "cooling";
  return "ok";
}

/** Cooldown for the nth consecutive rate failure: 60s doubling, capped at 15 min. Retry-After wins when present. */
export function cooldownMs(failures: number, retryAfterMs?: number | null): number {
  const backoff = COOLDOWN_BASE_MS * 2 ** Math.max(0, failures - 1);
  return Math.min(retryAfterMs ?? backoff, COOLDOWN_MAX_MS);
}

/**
 * Record one settled attempt: success clears everything, auth/quota exclude the slot, rate cools it.
 * Every outcome releases the in-flight count taken by pickAccount.
 */
export function observeAccount(state: AccountPoolState, failure: AccountFailure | null, now: number, retryAfterMs?: number | null): void {
  state.inFlight = Math.max(0, state.inFlight - 1);
  if (!failure) {
    resetAccount(state);
    return;
  }
  state.lastErrorKind = failure;
  if (failure === "auth") { state.authFailed = true; state.cooldownUntil = 0; return; }
  if (failure === "quota") { state.quotaExhausted = true; state.cooldownUntil = 0; return; }
  state.consecutiveFailures++;
  state.cooldownUntil = now + cooldownMs(state.consecutiveFailures, retryAfterMs);
}

/** Manual reset (or a successful re-login / key replacement): the slot becomes eligible again. */
export function resetAccount(state: AccountPoolState): void {
  state.consecutiveFailures = 0;
  state.cooldownUntil = 0;
  state.authFailed = false;
  state.quotaExhausted = false;
  state.lastErrorKind = undefined;
}

/** Sticky keys are per provider: the same session id on two providers must not share a slot. */
export function stickyKey(provider: string, sessionId: string): string {
  return `${provider}\u0000${sessionId}`;
}

/** Identity of a deferred job, so fetch/cancel can return to the slot that submitted it. */
export function deferredKey(handle: DeferredHandle): string {
  return `${handle.provider}\u0000${handle.api}\u0000${handle.modelId}\u0000${handle.id}`;
}

/** Remember the slot a session used, keeping the map bounded (oldest session evicted first). */
export function rememberSession(sticky: Map<string, string>, sessionId: string, slot: string, max = STICKY_SESSIONS_MAX): void {
  if (!sessionId) return;
  sticky.delete(sessionId);
  sticky.set(sessionId, slot);
  while (sticky.size > max) sticky.delete(sticky.keys().next().value!);
}

/**
 * Pick the account for one turn and update its state synchronously, so parallel turns cannot herd.
 * `states` is in config order, primary first. Order: sticky session slot, else LRU, else the
 * earliest-cooling slot, else the primary once (all auth-failed). Undefined when nothing has a credential.
 */
export function pickAccount(
  states: readonly AccountPoolState[],
  availability: (slot: string) => AccountAvailability,
  options: { now: number; sessionId?: string; sticky?: ReadonlyMap<string, string> },
): AccountPoolState | undefined {
  const now = options.now;
  const usable = states.filter((s) => {
    const a = availability(s.slot);
    return a.enabled && a.hasCredential && !s.authFailed && !s.quotaExhausted && s.cooldownUntil <= now;
  });
  const leastRecent = (list: readonly AccountPoolState[]): AccountPoolState | undefined =>
    list.reduce<AccountPoolState | undefined>((best, s) =>
      !best || s.lastUsedAt < best.lastUsedAt || (s.lastUsedAt === best.lastUsedAt && s.inFlight < best.inFlight) ? s : best, undefined);
  const stickySlot = options.sessionId ? options.sticky?.get(options.sessionId) : undefined;
  let pick = usable.find((s) => s.slot === stickySlot) ?? leastRecent(usable);
  if (!pick) {
    const hasSlot = (s: AccountPoolState): boolean => {
      const a = availability(s.slot);
      return a.enabled && a.hasCredential;
    };
    const cooling = states.filter((s) => hasSlot(s) && !s.authFailed && !s.quotaExhausted && s.cooldownUntil > now);
    pick = cooling.reduce<AccountPoolState | undefined>((best, s) => (!best || s.cooldownUntil < best.cooldownUntil ? s : best), undefined)
      ?? states.find(hasSlot);
  }
  if (!pick) return undefined;
  pick.lastUsedAt = now;
  pick.inFlight++;
  return pick;
}

// shortcut: health is in-memory only, so a restart loses cooldowns and the first failure re-cools; persist it when users ask.

// ---------------------------------------------------------------- registry

/** Non-secret account metadata storage (settings.json), supplied by SettingsService. */
export interface PoolSettings {
  accounts(): Record<string, ProviderAccountMeta[]>;
  saveAccounts(provider: string, accounts: ProviderAccountMeta[]): Promise<void>;
}

export interface PoolRegistryOptions {
  inner: MutableModels;
  store: CredentialStore;
  settings: PoolSettings;
  now?: () => number;
}

interface SlotEntry {
  slot: string;
  primary: boolean;
}

interface Registration {
  publicId: string;
  base: Provider;
  slots: SlotEntry[];
}

/** Rewrite a synthetic slot id back to the public provider id. */
export function publicModel<T extends { provider: string }>(model: T): T {
  const provider = providerOfSlot(model.provider);
  return provider === model.provider ? model : { ...model, provider };
}

function dedupeModels<T extends { provider: string; id: string; type?: string }>(models: readonly T[]): T[] {
  const seen = new Set<string>();
  return models.filter((m) => {
    const key = `${m.type ?? "chat"}:${m.provider}:${m.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Owns the synthetic pi-ai providers registered in `inner`: one per credential slot, all sharing the
 * base provider's catalog and streams. Also owns the in-memory health/stickiness state.
 */
export class PoolRegistry {
  readonly inner: MutableModels;
  readonly store: CredentialStore;
  readonly settings: PoolSettings;
  readonly now: () => number;
  #regs = new Map<string, Registration>();
  #states = new Map<string, AccountPoolState>();
  #sticky = new Map<string, string>();
  #deferred = new Map<string, string>();
  #stored = new Set<string>();
  #syncChain: Promise<void> = Promise.resolve();

  constructor({ inner, store, settings, now = Date.now }: PoolRegistryOptions) {
    this.inner = inner;
    this.store = store;
    this.settings = settings;
    this.now = now;
  }

  registration(publicId: string): Registration | undefined { return this.#regs.get(publicId); }
  registrations(): Registration[] { return [...this.#regs.values()]; }
  state(slot: string): AccountPoolState | undefined { return this.#states.get(slot); }
  slots(publicId: string): SlotEntry[] { return this.#regs.get(publicId)?.slots ?? []; }
  primarySlot(publicId: string): string { return this.#regs.get(publicId)?.slots[0]?.slot ?? publicId; }

  /** The slot to use for a model/provider ref: itself when already a slot, else the primary. */
  slotFor(provider: string): string {
    if (providerOfSlot(provider) !== provider) return provider;
    return this.primarySlot(provider);
  }

  #meta(provider: string): ProviderAccountMeta[] {
    return this.settings.accounts()[provider] ?? [];
  }

  #enabled(slot: string): boolean {
    const provider = providerOfSlot(slot);
    return this.#meta(provider).find((m) => m.slot === slot)?.enabled ?? true;
  }

  /**
   * Whether a slot may authenticate: a stored credential, or the primary's ambient env when the
   * provider has no stored account at all (design decision 5).
   */
  slotConfigured(slot: string): boolean {
    if (this.#stored.has(slot)) return true;
    const provider = providerOfSlot(slot);
    if (slot !== provider) return false;
    return ![...this.#stored].some((s) => providerOfSlot(s) === provider);
  }

  #availability = (slot: string): AccountAvailability => ({ enabled: this.#enabled(slot), hasCredential: this.slotConfigured(slot) });

  /** Slot discovery: metadata is the label store, stored credentials are the source of truth. */
  #discovered(provider: string): string[] {
    const out: string[] = [provider];
    const add = (slot: string) => {
      if (slot !== provider && isSlotOf(provider, slot) && !out.includes(slot) && out.length < MAX_ACCOUNTS_PER_PROVIDER) out.push(slot);
    };
    for (const m of this.#meta(provider)) add(m.slot);
    for (const s of this.#stored) add(s);
    return out;
  }

  #synthetic(base: Provider, slot: string): Provider {
    const primary = slot === base.id;
    const auth: ProviderAuth = primary ? base.auth : {
      ...(base.auth.apiKey ? {
        apiKey: {
          ...base.auth.apiKey,
          // Extra slots never fall back to ambient env: only their own stored credential counts.
          resolve: (input) => (input.credential ? base.auth.apiKey!.resolve!(input) : Promise.resolve(undefined)),
        } satisfies ApiKeyAuth,
      } : {}),
      ...(base.auth.oauth ? { oauth: base.auth.oauth } : {}),
    };
    const dispatch = <T extends Model<Api>>(model: T): T => ({ ...model, provider: base.id });
    return {
      ...base,
      id: slot,
      auth,
      getModels: () => base.getModels(),
      ...(base.getAllModels ? { getAllModels: () => base.getAllModels!() } : {}),
      ...(base.refreshModels ? { refreshModels: (ctx) => base.refreshModels!(ctx) } : {}),
      ...(base.filterModels ? { filterModels: (models, credential) => base.filterModels!(models, credential) } : {}),
      ...(base.filterAllModels ? { filterAllModels: (models, credential) => base.filterAllModels!(models, credential) } : {}),
      stream: (model, context, options) => base.stream(dispatch(model), context, options),
      streamSimple: (model, context, options) => base.streamSimple(dispatch(model), context, options),
      ...(base.fetchDeferred ? { fetchDeferred: (model, handle, options) => base.fetchDeferred!(dispatch(model), handle, options) } : {}),
      ...(base.cancelDeferred ? { cancelDeferred: (model, handle, options) => base.cancelDeferred!(dispatch(model), handle, options) } : {}),
      ...(base.generateImages ? { generateImages: (model, context, options) => base.generateImages!(model, context, options) } : {}),
      ...(base.classify ? { classify: (model, context, options) => base.classify!(model, context, options) } : {}),
    };
  }

  #rebuild(provider: string): void {
    const reg = this.#regs.get(provider);
    if (!reg) return;
    const slots = this.#discovered(provider);
    for (const old of reg.slots) {
      if (slots.includes(old.slot)) continue;
      this.inner.deleteProvider(old.slot);
      this.#states.delete(old.slot);
    }
    for (const slot of slots) {
      if (!reg.slots.some((s) => s.slot === slot)) this.inner.setProvider(this.#synthetic(reg.base, slot));
      if (!this.#states.has(slot)) this.#states.set(slot, newAccountState(slot));
    }
    reg.slots = slots.map((slot) => ({ slot, primary: slot === provider }));
  }

  /** Register (or re-register) a base provider: primary keeps the public id, extras get their slot ids. */
  register(base: Provider): void {
    const publicId = base.id;
    const old = this.#regs.get(publicId);
    if (old) for (const s of old.slots) { this.inner.deleteProvider(s.slot); this.#states.delete(s.slot); }
    this.#regs.set(publicId, { publicId, base, slots: [] });
    this.#rebuild(publicId);
    void this.sync();
  }

  unregister(publicId: string): void {
    const reg = this.#regs.get(publicId);
    if (!reg) return;
    for (const s of reg.slots) { this.inner.deleteProvider(s.slot); this.#states.delete(s.slot); }
    this.#regs.delete(publicId);
  }

  /** Re-read the credential store, then rebuild every registration's slots. */
  sync(): Promise<void> {
    this.#syncChain = this.#syncChain.then(async () => {
      const list = await this.store.list();
      this.#stored = new Set(list.map((c) => c.providerId));
      for (const id of this.#regs.keys()) this.#rebuild(id);
    }).catch(() => undefined);
    return this.#syncChain;
  }

  /** Clear health for one slot after a re-login, key replacement or promotion. */
  reset(slot: string): void {
    const state = this.#states.get(slot);
    if (state) resetAccount(state);
  }

  /** Release the in-flight count of a pick that produced no assistant message (deferred/cancel/images/classify). */
  release(slot: string): void {
    const state = this.#states.get(slot);
    if (state) state.inFlight = Math.max(0, state.inFlight - 1);
  }

  /** Bind a deferred handle to the slot that submitted it, so a later fetch/cancel cannot pick another. */
  bindDeferred(handle: DeferredHandle, slot: string): void {
    const key = deferredKey(handle);
    this.#deferred.delete(key);
    this.#deferred.set(key, slot);
    while (this.#deferred.size > STICKY_SESSIONS_MAX) this.#deferred.delete(this.#deferred.keys().next().value!);
  }

  /** The slot a deferred handle belongs to: its binding, or an extra slot id carried by the handle itself. */
  deferredSlot(handle: DeferredHandle): string | undefined {
    const bound = this.#deferred.get(deferredKey(handle));
    if (bound) return bound;
    // The primary shares the public provider id, so only an extra slot id is unambiguous on its own.
    return providerOfSlot(handle.provider) !== handle.provider && this.#states.has(handle.provider) ? handle.provider : undefined;
  }

  /** Whether another account of the provider could take a turn right now (engine failover, PR 4). */
  hasAvailable(publicId: string): boolean {
    const reg = this.#regs.get(publicId);
    if (!reg) return false;
    const now = this.now();
    return reg.slots.some(({ slot }) => {
      const s = this.#states.get(slot);
      return s && this.#availability(slot).enabled && this.#availability(slot).hasCredential
        && !s.authFailed && !s.quotaExhausted && s.cooldownUntil <= now;
    });
  }

  /** Pick a slot for one turn (synchronously, so parallel turns cannot herd) and record stickiness. */
  pick(publicId: string, sessionId?: string): string {
    const reg = this.#regs.get(publicId);
    if (!reg) return publicId;
    const states = reg.slots.map(({ slot }) => this.#states.get(slot) ?? newAccountState(slot)).filter((s) => this.#states.has(s.slot));
    const key = sessionId ? stickyKey(publicId, sessionId) : undefined;
    const chosen = pickAccount(states, this.#availability, { now: this.now(), sessionId: key, sticky: this.#sticky });
    // Disabled accounts are never used, even as a last resort: only an enabled slot with a credential.
    const slot = chosen?.slot ?? reg.slots.find(({ slot }) => this.#enabled(slot) && this.slotConfigured(slot))?.slot;
    if (!slot) throw new Error(`provider "${publicId}" has no enabled account with a credential`);
    if (key) rememberSession(this.#sticky, key, slot);
    return slot;
  }

  /** A model re-pointed at the chosen slot's synthetic provider. */
  modelForSlot<T extends { provider: string }>(model: T, slot: string): T {
    return { ...model, provider: slot };
  }

  /** Record a settled assistant message: success clears the slot, auth/quota exclude it, rate cools it. */
  observeMessage(slot: string, message: AssistantMessage): void {
    const state = this.#states.get(slot);
    if (!state) return;
    // A deferred submission is not a success: it only releases the turn's in-flight count.
    if (message.stopReason === "aborted" || message.stopReason === "deferred") { this.release(slot); return; }
    if (message.stopReason === "error") {
      const failure = classifyAccountFailure(message.errorMessage, undefined);
      // An unclassified error (e.g. context overflow) is not a success: never clear a cooldown on it.
      if (failure) observeAccount(state, failure, this.now(), parseRetryAfterMs(message.errorMessage));
      else this.release(slot);
      return;
    }
    observeAccount(state, null, this.now());
  }

  /** Observe a stream's final message without consuming it (result() resolves when the stream ends). */
  observeStream(slot: string, stream: AssistantMessageEventStream): void {
    void stream.result().then(
      (message) => this.observeMessage(slot, message),
      () => this.release(slot),
    );
  }

  /** Delete one account; deleting the primary promotes the most recently used extra into the bare slot. */
  async removeAccount(slot: string): Promise<void> {
    const provider = providerOfSlot(slot);
    const meta = this.#meta(provider);
    const slots = this.#discovered(provider);
    // Only a slot with a real stored credential may take over the primary id; metadata alone is not an account.
    const promotable = slot === provider && slots.length > 1
      ? slots.filter((s) => s !== provider && this.#stored.has(s))
      : [];
    const promoted = promotable.reduce<string | undefined>(
      (best, s) => (best === undefined || (this.#states.get(s)?.lastUsedAt ?? 0) > (this.#states.get(best)?.lastUsedAt ?? 0) ? s : best), undefined);
    const credential = promoted ? await this.store.read(promoted) : undefined;
    if (promoted && credential) {
      const promotedMeta = meta.find((m) => m.slot === promoted);
      await this.store.modify(provider, async () => credential);
      await this.store.delete(promoted);
      // A credential-only extra has no metadata: the new primary gets a proper label, never the raw slot id.
      await this.settings.saveAccounts(provider, [
        {
          slot: provider,
          label: promotedMeta?.label ?? "Primary",
          enabled: promotedMeta?.enabled ?? true,
          createdAt: promotedMeta?.createdAt ?? new Date(this.now()).toISOString(),
        },
        ...meta.filter((m) => m.slot !== provider && m.slot !== promoted),
      ]);
    } else {
      await this.store.delete(slot);
      await this.settings.saveAccounts(provider, meta.filter((m) => m.slot !== slot));
    }
    await this.sync();
    if (slot === provider) this.reset(provider);
  }
}

// ---------------------------------------------------------------- facade

type AuthOverrides = Parameters<Models["getAuth"]>[1];

/**
 * The only Models handed to the engine/settings/API. Public refs are the real provider ids; inside,
 * each operation picks a credential slot and delegates to that slot's synthetic provider.
 */
export class PooledModels implements MutableModels {
  readonly registry: PoolRegistry;

  constructor(registry: PoolRegistry) { this.registry = registry; }

  #inner(): MutableModels { return this.registry.inner; }

  // ------------------------------------------------------------ providers and catalogs

  getProviders(): readonly Provider[] { return this.registry.registrations().map((r) => r.base); }

  getProvider(id: string): Provider | undefined { return this.registry.registration(id)?.base ?? this.#inner().getProvider(id); }

  getModels(provider?: string): readonly Model<Api>[] {
    if (!provider) return dedupeModels(this.registry.registrations().flatMap((r) => r.base.getModels().map(publicModel)));
    return this.#inner().getModels(provider).map(publicModel);
  }

  getModel(provider: string, id: string): Model<Api> | undefined {
    const reg = this.registry.registration(provider);
    const model = reg
      ? this.#inner().getModel(provider, id) ?? reg.slots.map((s) => this.#inner().getModel(s.slot, id)).find((m) => m)
      : this.#inner().getModel(provider, id);
    return model ? publicModel(model) : undefined;
  }

  getModelsOfType<TType extends ModelType>(type: TType, provider?: string): readonly ModelTypeMap[TType][] {
    const models = provider
      ? this.#inner().getModelsOfType(type, provider)
      : this.registry.registrations().flatMap((r) => this.#inner().getModelsOfType(type, r.publicId));
    return dedupeModels(models.map(publicModel)) as readonly ModelTypeMap[TType][];
  }

  getModelOfType<TType extends ModelType>(type: TType, provider: string, id: string): ModelTypeMap[TType] | undefined {
    const model = this.#inner().getModelOfType(type, provider, id);
    return model ? publicModel(model) as ModelTypeMap[TType] : undefined;
  }

  getAllModels(provider?: string): readonly AnyModel[] {
    const models = provider
      ? this.#inner().getAllModels(provider)
      : this.registry.registrations().flatMap((r) => this.#inner().getAllModels(r.publicId));
    return dedupeModels(models.map(publicModel)) as readonly AnyModel[];
  }

  // ------------------------------------------------------------ auth and credentials

  async checkAuth(providerId: string, options?: AuthOperationOptions): Promise<AuthCheck | undefined> {
    const reg = this.registry.registration(providerId);
    if (!reg) return this.#inner().checkAuth(providerId, options);
    for (const { slot } of reg.slots) {
      if (!this.registry.slotConfigured(slot)) continue;
      const check = await this.#inner().checkAuth(slot, options).catch(() => undefined);
      if (check) return check;
    }
    return undefined;
  }

  async getAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly Model<Api>[]> {
    const reg = providerId ? this.registry.registration(providerId) : undefined;
    if (providerId && !reg) return (await this.#inner().getAvailable(providerId, options)).map(publicModel);
    const regs = reg ? [reg] : this.registry.registrations();
    const out: Model<Api>[] = [];
    for (const r of regs) for (const { slot } of r.slots) {
      if (!this.registry.slotConfigured(slot)) continue;
      out.push(...(await this.#inner().getAvailable(slot, options)).map(publicModel));
    }
    return dedupeModels(out);
  }

  async getAvailableOfType<TType extends ModelType>(type: TType, providerId?: string, options?: AuthOperationOptions): Promise<readonly ModelTypeMap[TType][]> {
    const regs = providerId ? [this.registry.registration(providerId)] : this.registry.registrations();
    const out: ModelTypeMap[TType][] = [];
    for (const r of regs) {
      if (!r) { if (providerId) out.push(...await this.#inner().getAvailableOfType(type, providerId, options)); continue; }
      for (const { slot } of r.slots) {
        if (!this.registry.slotConfigured(slot)) continue;
        out.push(...await this.#inner().getAvailableOfType(type, slot, options));
      }
    }
    return dedupeModels(out.map(publicModel)) as ModelTypeMap[TType][];
  }

  async getAllAvailable(providerId?: string, options?: AuthOperationOptions): Promise<readonly AnyModel[]> {
    const regs = providerId ? [this.registry.registration(providerId)] : this.registry.registrations();
    const out: AnyModel[] = [];
    for (const r of regs) {
      if (!r) { if (providerId) out.push(...await this.#inner().getAllAvailable(providerId, options)); continue; }
      for (const { slot } of r.slots) {
        if (!this.registry.slotConfigured(slot)) continue;
        out.push(...await this.#inner().getAllAvailable(slot, options));
      }
    }
    return dedupeModels(out.map(publicModel)) as AnyModel[];
  }

  getAuth(providerId: string, overrides?: AuthOverrides): Promise<AuthResult | undefined>;
  getAuth(model: AnyModel, overrides?: AuthOverrides): Promise<AuthResult | undefined>;
  getAuth(target: string | AnyModel, overrides?: AuthOverrides): Promise<AuthResult | undefined> {
    if (typeof target === "string") return this.#inner().getAuth(this.registry.primarySlot(target), overrides);
    const slot = this.registry.slotFor(target.provider);
    return this.#inner().getAuth({ ...target, provider: slot } as AnyModel, overrides);
  }

  async login(providerId: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential> {
    const slot = this.registry.primarySlot(providerId);
    const credential = await this.#inner().login(slot, type, interaction, options);
    await this.registry.sync();
    this.registry.reset(slot);
    return credential;
  }

  /** Sign in to one specific account slot (pi-ai persists at the synthetic provider id under its lock). */
  async loginToAccount(providerId: string, slot: string, type: AuthType, interaction: AuthInteraction, options?: LoginOptions): Promise<Credential> {
    if (!isSlotOf(providerId, slot)) throw new Error(`"${slot}" is not an account of "${providerId}"`);
    const credential = await this.#inner().login(slot, type, interaction, options);
    await this.registry.sync();
    this.registry.reset(slot);
    return credential;
  }

  async logout(providerId: string, options?: AuthOperationOptions): Promise<void> {
    const reg = this.registry.registration(providerId);
    if (!reg) return this.#inner().logout(providerId, options);
    for (const { slot } of reg.slots) await this.#inner().logout(slot, options);
    await this.registry.sync();
  }

  async refresh(options?: ModelsRefreshOptions): Promise<ModelsRefreshResult> {
    const requested = options?.providers;
    const targets = requested ? requested.filter((p) => this.registry.registration(p)) : this.registry.registrations().map((r) => r.publicId);
    const passthrough = requested ? requested.filter((p) => !this.registry.registration(p)) : [];
    const ids = targets.map((p) => this.registry.primarySlot(p));
    const back = new Map(ids.map((id, i) => [id, targets[i]!]));
    const result = await this.#inner().refresh({ ...options, providers: [...ids, ...passthrough] });
    const errors = new Map<string, Error>();
    for (const [id, error] of result.errors) errors.set(back.get(id) ?? id, error);
    return { aborted: result.aborted, errors };
  }

  // ------------------------------------------------------------ requests

  stream<TApi extends Api>(model: Model<TApi>, context: Context, options?: ModelsApiStreamOptions<TApi>): AssistantMessageEventStream {
    const slot = this.registry.pick(model.provider, options?.sessionId);
    const stream = this.#inner().stream(this.registry.modelForSlot(model, slot), context, options);
    this.registry.observeStream(slot, stream);
    return stream;
  }

  async complete<TApi extends Api>(model: Model<TApi>, context: Context, options?: ModelsApiStreamOptions<TApi>): Promise<AssistantMessage> {
    const slot = this.registry.pick(model.provider, options?.sessionId);
    const message = await this.#inner().complete(this.registry.modelForSlot(model, slot), context, options);
    this.registry.observeMessage(slot, message);
    return message;
  }

  streamSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): AssistantMessageEventStream {
    const slot = this.registry.pick(model.provider, options?.sessionId);
    const stream = this.#inner().streamSimple(this.registry.modelForSlot(model, slot), context, options);
    this.registry.observeStream(slot, stream);
    return stream;
  }

  async completeSimple(model: Model<Api>, context: Context, options?: ModelsSimpleStreamOptions): Promise<AssistantMessage> {
    const slot = this.registry.pick(model.provider, options?.sessionId);
    const message = await this.#inner().completeSimple(this.registry.modelForSlot(model, slot), context, options);
    this.registry.observeMessage(slot, message);
    return message;
  }

  streamDeferred(model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredFetchOptions): AssistantMessageEventStream {
    const slot = this.registry.deferredSlot(handle) ?? this.registry.pick(handle.provider);
    this.registry.bindDeferred(handle, slot);
    const stream = this.#inner().streamDeferred(this.registry.modelForSlot(model, slot), { ...handle, provider: slot }, options);
    this.registry.observeStream(slot, stream);
    return stream;
  }

  async fetchDeferred(model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredFetchOptions): Promise<AssistantMessage> {
    const slot = this.registry.deferredSlot(handle) ?? this.registry.pick(handle.provider);
    this.registry.bindDeferred(handle, slot);
    const message = await this.#inner().fetchDeferred(this.registry.modelForSlot(model, slot), { ...handle, provider: slot }, options);
    this.registry.observeMessage(slot, message);
    return message;
  }

  async cancelDeferred(model: Model<Api>, handle: DeferredHandle, options?: ModelsDeferredCancelOptions): Promise<void> {
    const slot = this.registry.deferredSlot(handle) ?? this.registry.pick(handle.provider);
    this.registry.bindDeferred(handle, slot);
    try {
      await this.#inner().cancelDeferred(this.registry.modelForSlot(model, slot), { ...handle, provider: slot }, options);
    } finally {
      this.registry.release(slot);
    }
  }

  async generateImages(model: ImageModel<ImageApi>, context: ImagesContext, options?: ModelsImagesOptions): Promise<AssistantImages> {
    const slot = this.registry.pick(model.provider);
    try {
      return await this.#inner().generateImages(this.registry.modelForSlot(model, slot), context, options);
    } finally {
      this.registry.release(slot);
    }
  }

  async classify(model: ClassifierModel<ClassifierApi>, context: ClassifierContext, options?: ModelsClassifierOptions): Promise<ClassifierResult> {
    const slot = this.registry.pick(model.provider);
    try {
      return await this.#inner().classify(this.registry.modelForSlot(model, slot), context, options);
    } finally {
      this.registry.release(slot);
    }
  }

  // ------------------------------------------------------------ mutable surface

  setProvider(provider: Provider): void { this.registry.register(provider); }
  deleteProvider(id: string): void { this.registry.unregister(id); }
  clearProviders(): void {
    for (const r of this.registry.registrations()) this.registry.unregister(r.publicId);
  }
}

/** Reset a slot's health after its credential changed; a no-op when the pool is off. */
export function resetSlotHealth(models: Models, slot: string): void {
  if (models instanceof PooledModels) models.registry.reset(slot);
}
