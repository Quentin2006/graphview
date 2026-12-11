// Pure text classification of model/provider failures, shared by the run loop and the provider-account
// pool (design H8). No I/O and no engine imports: run.ts re-exports this module's classifier.

/** Cap for a provider-supplied Retry-After and for the escalating quota cooldown. */
export const MAX_PROVIDER_COOLDOWN_MS = 3_600_000;
/** Floor for a provider-supplied Retry-After: zero/past values must never tight-loop. */
export const MIN_RETRY_AFTER_MS = 1_000;

const FATAL_MODEL_FAILURE = [
  /context (?:window|length) (?:overflow|exceeded)/, /maximum context length/, /prompt is too long/,
  /token limit/, /input.*too long/, /invalid (?:request|api key|authentication)/,
  /\b401\b/, /\b403\b/, /unauthorized/, /forbidden/, /permission[_ -]?denied/,
  /model (?:not found|does not exist|is not available|unknown)/, /unknown model/,
];

/** Quota/balance exhaustion: waiting out a cooldown may heal it, but burning attempts/resumes cannot. */
const QUOTA_MODEL_FAILURE = [
  /insufficient (?:quota|balance|credits?)/, /insufficient_quota/, /quota[_ -]?(?:exceeded|exhausted|limit(?:ed|ing)?)/,
  /(?:exceeded|exhausted|exhausting)[^.]{0,24}quota/, /quota[^.]{0,24}(?:exceeded|exhausted)/,
  /billing (?:quota|limit|exceeded|error)/, /credits? (?:exhausted|depleted|insufficient|balance)/,
  /balance (?:exhausted|insufficient|too low|depleted)/, /out of (?:credits?|quota|balance)/,
  /usage limit[^.]{0,24}(?:reached|exceeded)/, /rate limit[^.]{0,24}(?:quota|billing|credit)/,
];

const TRANSIENT_MODEL_FAILURE = [
  /\btimeout\b|timed?[ -]?out/, /\bETIMEDOUT\b/i, /\bECONN(?:RESET|REFUSED|ABORTED)\b/i,
  /\bE(?:HOST|AI)_?NOTFOUND\b/i, /\bENOTFOUND\b/i, /\bEAI_AGAIN\b/i, /\bESOCKETTIMEDOUT\b/i,
  /\bUND_ERR_[A-Z0-9_]+\b/i, /socket hang up/i, /connection (?:reset|refused|closed|lost)/i,
  /network|connect(?:ion)? (?:error|failed)/i, /\bHTTP\s*(?:408|409|425|429|[5]\d\d)\b/i,
  /overload/i, /rate limit/i, /throttl/i, /service unavailable/i, /bad gateway/i,
  /temporar(?:y|ily)/i, /retry(?:able| later)/i,
];

/**
 * A Retry-After carried in error text, in ms, capped at MAX_PROVIDER_COOLDOWN_MS. Accepts
 * `Retry-After: 120`, `retry_after=120`, `retry after 120s`, and HTTP-date values; null when absent.
 */
export function parseRetryAfterMs(text: string | undefined, now = Date.now()): number | null {
  if (!text) return null;
  const cap = (ms: number) => Math.min(MAX_PROVIDER_COOLDOWN_MS, Math.max(MIN_RETRY_AFTER_MS, Math.floor(ms)));
  const numeric = /retry[-_ ]?after\s*[:=]?\s*(\d+(?:\.\d+)?)\s*(ms|millis(?:econd)?s?|s|sec(?:ond)?s?|m|min(?:ute)?s?)?/i.exec(text);
  if (numeric) {
    const n = Number(numeric[1]);
    const unit = (numeric[2] ?? "s").toLowerCase();
    return cap(n * (unit.startsWith("m") && !unit.startsWith("ms") && unit !== "millis" && !unit.startsWith("millis") ? 60_000 : unit.startsWith("ms") || unit.startsWith("millis") ? 1 : 1_000));
  }
  const dated = /retry[-_ ]?after\s*[:=]\s*([^\r\n,;]+(?:,[^\r\n;]+)?)/i.exec(text);
  if (dated) {
    const at = Date.parse(dated[1]!.trim().replace(/\s+(?:\(|\[).*$/, ""));
    if (Number.isFinite(at)) return cap(at - now);
  }
  return null;
}

export type ModelFailureClassification =
  | { kind: "transient"; text: string }
  | { kind: "quota"; text: string };

/**
 * Classify a settled model error. Fatal auth/context/model/invalid-request errors return null (terminal, as
 * before). Quota exhaustion and rate limits carrying a Retry-After are "quota": the node parks for a provider
 * cooldown without spending an attempt or a resume. Short transients (including a bare 429) keep the resume path.
 */
export function classifyModelFailureKind(reason: string | undefined, detail: string | undefined): ModelFailureClassification | null {
  const text = `${reason ?? ""} ${detail ?? ""}`;
  const lower = text.toLowerCase();
  const shown = detail || reason || "model error";
  // Quota/credit exhaustion first: providers often report it with a 401/403 or an
  // "invalid request" wrapper, and the fatal check would burn attempts on it. Waiting may heal it.
  if (QUOTA_MODEL_FAILURE.some((re) => re.test(lower))) return { kind: "quota", text: shown };
  if (FATAL_MODEL_FAILURE.some((re) => re.test(lower))) return null;
  if (/\b429\b/.test(text) && /rate.?limit|throttl|too many requests/i.test(text) && parseRetryAfterMs(text) !== null)
    return { kind: "quota", text: shown };
  return TRANSIENT_MODEL_FAILURE.some((re) => re.test(text) || re.test(lower)) ? { kind: "transient", text: shown } : null;
}

export function isQuotaModelFailure(reason: string | undefined, detail: string | undefined): boolean {
  return classifyModelFailureKind(reason, detail)?.kind === "quota";
}

/** Short-transient text for the resume path, or null for fatal and quota (cooldown) failures. */
export function classifyModelFailure(reason: string | undefined, detail: string | undefined): string | null {
  const c = classifyModelFailureKind(reason, detail);
  return c?.kind === "transient" ? c.text : null;
}

/**
 * Conservative auth-failure match (401/403 status or a credential word tied to invalid/missing/rejected):
 * retrying can never fix a bad API key, so these fail terminally instead of consuming attempts.
 */
export function isAuthModelFailure(reason: string | undefined, detail: string | undefined): boolean {
  const lower = `${reason ?? ""} ${detail ?? ""}`.toLowerCase();
  return [
    /\b401\b/, /\b403\b/, /unauthori[sz]ed/,
    /invalid (?:api[_ -]?key|authentication|credentials?)/, /invalid_credential/,
    /(?:api[_ -]?key|authentication|credentials?) (?:is )?(?:invalid|missing|expired|rejected|incorrect)/,
    /authentication (?:failed|error)/,
  ].some((re) => re.test(lower));
}

/** What a settled model error means for ONE provider account (design H8). */
export type AccountFailure = "auth" | "quota" | "rate";

/** Payment signals the run classifier leaves fatal, but the pool must still exclude the account on. */
const ACCOUNT_QUOTA = [/\b402\b/, /payment required/];

/**
 * Which account action a settled error calls for: exclude on auth, exclude on quota, cool down on rate.
 * A 429 carrying a Retry-After is "quota" for the run loop (it parks), but it is still a rate limit for one
 * account, so only real credit exhaustion excludes the account.
 */
export function classifyAccountFailure(reason: string | undefined, detail: string | undefined): AccountFailure | null {
  if (isAuthModelFailure(reason, detail)) return "auth";
  const lower = `${reason ?? ""} ${detail ?? ""}`.toLowerCase();
  if (QUOTA_MODEL_FAILURE.some((re) => re.test(lower))) return "quota";
  if (classifyModelFailureKind(reason, detail)) return "rate";
  return ACCOUNT_QUOTA.some((re) => re.test(lower)) ? "quota" : null;
}
