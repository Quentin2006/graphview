// Run export bundle: graph.json + per-node run state and transcripts as one JSON download.
// Sources are graph.json, the live run view and transcripts (via the caller's transcriptOf, which
// the route wires to engine.items — the same buildItems snapshot behind the node stream route, so
// per-item caps from run settings already apply). container.env / credentials are never read here,
// and graph nodes carry no env values; transcripts can still contain agent-printed secrets, which
// the best-effort redaction below removes (see meta.redaction). It is a heuristic, not a guarantee.
import type { Graph } from "../shared/types.ts";
import type { LiveRunState } from "../shared/runstate.ts";
import { SECRET_PATTERNS } from "./library.ts";
import { redactKnownSecretValues } from "./engine/secrets.ts";

/** Total bundle cap; past it the oldest transcript items are dropped (see enforceCap). */
export const MAX_EXPORT_BYTES = 8 * 1024 * 1024;
const REDACTED = "[redacted]";
/**
 * Values under secret-named keys are replaced wholesale, whatever they contain. Segments are the
 * key split on camelCase/non-letters, so innocent keys like `monkey` or `keyboard` survive while
 * `apiKey`, `access_token`, `tokens`, `credentials` and `authKey` do not. Plural/variant segments
 * are included, so counter keys like `totalTokens`/`inputTokens`/`tokenCount` also match — they
 * stay safe because only string (and object/array) values under a secret-named key are redacted:
 * numeric/boolean counter values are kept untouched, and token counters are numbers, not secrets.
 * (A string-valued `totalTokens` would be redacted; that false positive is accepted over
 * allowlisting `…Tokens` keys, which would exempt real plural secrets like `accessTokens`.)
 */
const SECRET_KEY_SEGMENTS = new Set([
  "key", "keys", "apikey", "privatekey",
  "token", "tokens", "secret", "secrets",
  "password", "passwords", "passwd",
  "authorization", "auth", "authkey",
  "credential", "credentials",
]);
const keySegments = (k: string): string[] =>
  k.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase().split(/[^a-z]+/).filter(Boolean);
const isSecretKey = (k: string): boolean => keySegments(k).some((seg) => SECRET_KEY_SEGMENTS.has(seg));
/** Library secret patterns (library.ts), made global for replacement. */
const SECRET_RES = SECRET_PATTERNS.map(([, re]) =>
  new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`));

/**
 * Extra value patterns the library list misses, applied before it (they keep their label/host):
 * whole PEM blocks including the base64 body (plus an unterminated BEGIN-to-end fallback, since a
 * truncated block's body is still secret), Bearer tokens, credentials embedded in URLs (user:pass
 * or a token-only userinfo), and
 * assignment-free prose secrets (`the password is hunter2`, `token: abc…`) where only the value
 * is replaced. The library's own `label[:=]value` pattern remains as a backstop afterwards.
 */
const PEM_RE = /-----BEGIN [A-Z][A-Z0-9 ]*-----[\s\S]*?-----END [A-Z][A-Z0-9 ]*-----/g;
const PEM_OPEN_RE = /-----BEGIN [A-Z][A-Z0-9 ]*-----[\s\S]*$/g;
const URL_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const BEARER_RE = /\b(Bearer\s+)\S+/gi;
const PROSE_SECRET_RE = /\b(passwords?|passwd|secrets?|tokens?|credentials?|api[_ -]?key)(\s+is\s+|\s*[:=]\s*)(\S{4,})/gi;

const redactString = (s: string): string => {
  // Injected project secret values (and their encodings) first: a pattern list cannot know them.
  let out = redactKnownSecretValues(s)
    .replace(PEM_RE, REDACTED)
    .replace(PEM_OPEN_RE, REDACTED)
    .replace(URL_CREDENTIALS_RE, `$1${REDACTED}@`)
    .replace(BEARER_RE, `$1${REDACTED}`)
    .replace(PROSE_SECRET_RE, `$1$2${REDACTED}`);
  for (const re of SECRET_RES) out = out.replace(re, REDACTED);
  return out;
};

/** Deep-copy `value` with secret-pattern matches in strings (and keys) and sensitive-key values replaced. */
export function redactSecrets(value: unknown): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      // Secret-named key: redact string values wholesale, and object/array values too (their
      // plain string leaves would otherwise survive pattern matching). Numbers/booleans/null
      // are kept — token counters (`totalTokens: 3`, `tokenCount: 42`) are numbers, not secrets.
      out[redactString(k)] = isSecretKey(k) && (typeof v === "string" || (v !== null && typeof v === "object"))
        ? REDACTED
        : redactSecrets(v);
    }
    return out;
  }
  return value;
}

export interface ExportBundleOptions {
  graph: Graph;
  live: LiveRunState | null;
  /** Per-node transcript items (the route passes engine.items keyed by conversation id). */
  transcriptOf?: (nodeId: string, conversationId: number | null) => Promise<readonly unknown[]>;
  exportedAt?: string;
  /** Total serialized byte cap (tests use a small one). */
  maxBytes?: number;
}

const byteLen = (s: string): number => new TextEncoder().encode(s).length;

/**
 * Drop oldest (front) transcript items round-robin across nodes until the serialized bundle fits
 * `maxBytes`, flagging each touched node (and the bundle meta) `truncated`.
 * shortcut: graph/meta/node fields are never truncated, so a bundle over the cap on those alone
 * stays over it; raise MAX_EXPORT_BYTES if that ever matters.
 */
function enforceCap(bundle: Record<string, any>, maxBytes: number): void {
  let size = byteLen(JSON.stringify(bundle));
  while (size > maxBytes) {
    let dropped = 0;
    const excess = size - maxBytes;
    let progressed = false;
    while (dropped < excess) {
      let any = false;
      for (const node of bundle.nodes as Array<{ transcript: unknown[]; transcriptTruncated?: boolean }>) {
        if (!node.transcript.length) continue;
        any = true;
        progressed = true;
        const [first] = node.transcript.splice(0, 1);
        node.transcriptTruncated = true;
        bundle.meta.truncated = true;
        dropped += byteLen(JSON.stringify(first) ?? "") + 1;
        if (dropped >= excess) break;
      }
      if (!any) break;
    }
    if (!progressed) break;
    size = byteLen(JSON.stringify(bundle));
  }
}

/** Build the (redacted, size-capped) export bundle for one graph. */
export async function buildExportBundle({ graph, live, transcriptOf, exportedAt, maxBytes = MAX_EXPORT_BYTES }: ExportBundleOptions): Promise<Record<string, unknown>> {
  const nodes = [];
  for (const n of graph.nodes) {
    const rec = live?.nodes[n.id];
    const conversationId = typeof rec?.conversationId === "number" ? rec.conversationId : null;
    let transcript: unknown[] = [];
    if (transcriptOf) {
      try { transcript = [...(await transcriptOf(n.id, conversationId))]; } catch { transcript = []; }
    }
    nodes.push({
      id: n.id,
      title: n.title,
      kind: rec?.kind ?? n.kind ?? "agent",
      status: rec?.status ?? "waiting",
      ...(typeof rec?.attempt === "number" ? { attempt: rec.attempt } : {}),
      ...(rec?.usage !== undefined ? { usage: rec.usage } : {}),
      outputFiles: [...(rec?.outputFiles ?? [])],
      ...(typeof rec?.summary === "string" ? { summary: rec.summary } : {}),
      ...(typeof rec?.failure === "string" ? { failure: rec.failure } : {}),
      transcript,
    });
  }
  const bundle = redactSecrets({
    exportedAt: exportedAt ?? new Date().toISOString(),
    meta: {
      redaction: "Best-effort heuristic: PEM blocks incl. bodies, Bearer-token/URL/prose/assigned secrets, known patterns, and string values under secret-named keys (key/token/secret/password/auth/credential variants incl. plurals) replaced with [redacted]; numeric/boolean values (token counters) kept. Encoded/split secrets can evade; container.env/credentials never included — review before sharing.",
      truncated: false,
    },
    graph,
    nodes,
  }) as Record<string, any>;
  enforceCap(bundle, maxBytes);
  return bundle;
}
