// Pure text classification of model/provider failures, shared by the run loop and the provider-account pool.
// No I/O and no engine imports: run.ts re-exports these so existing importers stay unchanged.

/**
 * Is this a model/provider error worth retrying in the SAME conversation? Auth, missing models, context overflow and
 * invalid requests are fatal: they need a configuration change or a fresh context. Everything matching a network,
 * timeout, rate-limit, overload or 5xx pattern is transient.
 */
export function classifyModelFailure(reason: string | undefined, detail: string | undefined): string | null {
  const text = `${reason ?? ""} ${detail ?? ""}`;
  const lower = text.toLowerCase();
  const fatal = [
    /context (?:window|length) (?:overflow|exceeded)/, /maximum context length/, /prompt is too long/,
    /token limit/, /input.*too long/, /invalid (?:request|api key|authentication)/,
    /\b401\b/, /\b403\b/, /unauthorized/, /forbidden/, /permission[_ -]?denied/,
    /model (?:not found|does not exist|is not available|unknown)/, /unknown model/, /insufficient (?:quota|balance|credits)/,
  ];
  if (fatal.some((re) => re.test(lower))) return null;
  const transient = [
    /\btimeout\b|timed?[ -]?out/, /\bETIMEDOUT\b/i, /\bECONN(?:RESET|REFUSED|ABORTED)\b/i,
    /\bE(?:HOST|AI)_?NOTFOUND\b/i, /\bENOTFOUND\b/i, /\bEAI_AGAIN\b/i, /\bESOCKETTIMEDOUT\b/i,
    /\bUND_ERR_[A-Z0-9_]+\b/i, /socket hang up/i, /connection (?:reset|refused|closed|lost)/i,
    /network|connect(?:ion)? (?:error|failed)/i, /\bHTTP\s*(?:408|409|425|429|[5]\d\d)\b/i,
    /overload/i, /rate limit/i, /throttl/i, /service unavailable/i, /bad gateway/i,
    /temporar(?:y|ily)/i, /retry(?:able| later)/i,
  ];
  return transient.some((re) => re.test(text) || re.test(lower)) ? (detail || reason || "model error") : null;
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

const QUOTA = [
  /\b402\b/, /insufficient (?:quota|balance|credits)/, /quota (?:exceeded|exhausted|reached)/,
  /exceeded (?:your )?(?:quota|credit limit)/, /out of credits/, /credit balance/, /payment required/,
];

/**
 * Which account action a settled error calls for: exclude on auth, exclude on quota, cool down on rate.
 * Rate mirrors the transient match (429/overload/5xx/network); quota is fatal but not auth-shaped.
 */
export function classifyAccountFailure(reason: string | undefined, detail: string | undefined): AccountFailure | null {
  if (isAuthModelFailure(reason, detail)) return "auth";
  if (classifyModelFailure(reason, detail)) return "rate";
  const lower = `${reason ?? ""} ${detail ?? ""}`.toLowerCase();
  return QUOTA.some((re) => re.test(lower)) ? "quota" : null;
}
