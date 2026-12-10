// Pure selection and health state for the multi-account provider pool (design H8, PR 1: unwired).
// No I/O and no pi-ai types: the PooledModels facade (a later PR) owns instances and calls these.
import type { AccountHealth } from "../../shared/settings.ts";
import type { AccountFailure } from "./model-errors.ts";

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
export function cooldownMs(failures: number, retryAfterMs?: number): number {
  const backoff = COOLDOWN_BASE_MS * 2 ** Math.max(0, failures - 1);
  return Math.min(retryAfterMs ?? backoff, COOLDOWN_MAX_MS);
}

/** Read a Retry-After hint out of an error text: "retry-after: 30", "retry in 2 minutes", ... Returns ms. */
export function parseRetryAfterMs(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const hit = /retry[- ]?after["']?\s*[:=]?\s*(\d+(?:\.\d+)?)/i.exec(text) ??
    /retry (?:in|after) (\d+(?:\.\d+)?)\s*(ms|s|seconds?|m|minutes?)?/i.exec(text);
  if (!hit) return undefined;
  const n = Number(hit[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = (hit[2] ?? "s").toLowerCase();
  const ms = unit === "ms" ? n : unit.startsWith("m") ? n * 60_000 : n * 1_000;
  return Math.min(ms, COOLDOWN_MAX_MS);
}

/**
 * Record one settled attempt: success clears everything, auth/quota exclude the slot, rate cools it.
 * Every outcome releases the in-flight count taken by pickAccount.
 */
export function observeAccount(state: AccountPoolState, failure: AccountFailure | null, now: number, retryAfterMs?: number): void {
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
