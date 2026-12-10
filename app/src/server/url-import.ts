// Import-from-URL fetch policy: https only, short timeout, size cap, manual redirects
// re-validated at every hop, private/loopback/link-local *literal* hosts rejected
// (same literal-only rule as the notify webhook in settings-api.ts; DNS rebinding
// to a private address is a documented residual, as there).
export const IMPORT_URL_MAX_BYTES = 1024 * 1024;
export const IMPORT_URL_TIMEOUT_MS = 10_000;
const MAX_REDIRECTS = 3;
const MAX_URL_CHARS = 2048;

export type UrlImportResult =
  | { ok: true; value: unknown }
  | { ok: false; errors: string[]; status: 400 | 502 };

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::") return true;
  if (host.includes(":")) return /^(fe8|fe9|fea|feb|fc|fd)/i.test(host); // link-local / ULA IPv6 literals
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!quad) return false;
  const [a, b] = [Number(quad[1]), Number(quad[2])];
  if (quad.some((p, i) => i > 0 && Number(p) > 255)) return true;
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127); // CGNAT
}

export function checkImportUrl(raw: string): { ok: true; url: URL } | { ok: false; error: string } {
  const url = raw.trim();
  if (!url) return { ok: false, error: "url must not be empty" };
  if (url.length > MAX_URL_CHARS) return { ok: false, error: "url is too long (max 2048 characters)" };
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { ok: false, error: "url must be a valid https URL" }; }
  if (parsed.protocol !== "https:") return { ok: false, error: "url must be a valid https URL" };
  if (parsed.username || parsed.password) return { ok: false, error: "url must not contain credentials" };
  if (isPrivateHost(parsed.hostname)) return { ok: false, error: "url must not point to a private, loopback or link-local address" };
  return { ok: true, url: parsed };
}

export async function fetchGraphFromUrl(raw: string, doFetch: typeof fetch = fetch): Promise<UrlImportResult> {
  const first = checkImportUrl(raw);
  if (!first.ok) return { ok: false, errors: [first.error], status: 400 };
  let url: URL = first.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    let res: Response;
    try {
      // shortcut: propagate hop timeouts only; no caller signal exists on this route
      res = await doFetch(url, { redirect: "manual", signal: AbortSignal.timeout(IMPORT_URL_TIMEOUT_MS), headers: { accept: "application/json" } });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      return { ok: false, errors: [timedOut ? "the URL did not answer in time" : "could not fetch that URL"], status: 502 };
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop === MAX_REDIRECTS) return { ok: false, errors: ["too many redirects"], status: 502 };
      let next: URL;
      try { next = new URL(loc, url); } catch { return { ok: false, errors: ["url redirected to an invalid address"], status: 502 }; }
      const checked = checkImportUrl(next.href);
      if (!checked.ok) return { ok: false, errors: [checked.error], status: 400 };
      url = checked.url;
      continue;
    }
    if (!res.ok) return { ok: false, errors: [`the URL answered ${res.status}`], status: 502 };
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > IMPORT_URL_MAX_BYTES)
      return { ok: false, errors: [`the graph at that URL is too large (max ${IMPORT_URL_MAX_BYTES / 1024 / 1024} MB)`], status: 502 };
    let text: string;
    try { text = await res.text(); } catch { return { ok: false, errors: ["the server closed the connection"], status: 502 }; }
    if (new TextEncoder().encode(text).byteLength > IMPORT_URL_MAX_BYTES)
      return { ok: false, errors: [`the graph at that URL is too large (max ${IMPORT_URL_MAX_BYTES / 1024 / 1024} MB)`], status: 502 };
    try { return { ok: true, value: JSON.parse(text) }; }
    catch { return { ok: false, errors: ["that URL did not return JSON"], status: 502 }; }
  }
  return { ok: false, errors: ["too many redirects"], status: 502 };
}
