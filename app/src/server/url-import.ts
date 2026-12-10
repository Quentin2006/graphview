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

function isPrivateIPv4(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127); // CGNAT
}

// Expand an IPv6 literal (compressed, hex tail, or dotted-quad tail) to 8 groups.
function ipv6Groups(host: string): number[] | null {
  let tail: number[] = [];
  let s = host;
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const q = dotted[1].split(".").map(Number);
    if (q.some((n) => n > 255)) return null;
    tail = [(q[0] << 8) | q[1], (q[2] << 8) | q[3]];
    s = s.slice(0, dotted.index);
    if (s.endsWith(":") && !s.endsWith("::")) s = s.slice(0, -1);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const groups = side.split(":").map((p) => parseInt(p, 16));
    return groups.every((g) => Number.isInteger(g) && g >= 0 && g <= 0xffff) ? groups : null;
  };
  const head = parseSide(halves[0]); const rest = halves.length === 2 ? parseSide(halves[1]) : [];
  if (!head || !rest) return null;
  if (halves.length === 1) {
    const groups = [...head, ...tail];
    return groups.length === 8 ? groups : null;
  }
  const missing = 8 - head.length - rest.length - tail.length;
  if (missing < 1) return null;
  return [...head, ...Array(missing).fill(0), ...rest, ...tail];
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || host === "::") return true;
  if (host.includes(":")) {
    // Unwrap IPv4-mapped IPv6 (::ffff:a.b.c.d, normalized by URL to ::ffff:xxxx:xxxx) before testing.
    const groups = ipv6Groups(host);
    if (groups && groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff)
      return isPrivateIPv4(groups[6] >> 8, groups[6] & 0xff);
    return /^(fe8|fe9|fea|feb|fc|fd)/i.test(host); // link-local / ULA IPv6 literals
  }
  const quad = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!quad) return false;
  if (quad.some((p, i) => i > 0 && Number(p) > 255)) return true;
  return isPrivateIPv4(Number(quad[1]), Number(quad[2]));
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
    const tooLarge: UrlImportResult = { ok: false, errors: [`the graph at that URL is too large (max ${IMPORT_URL_MAX_BYTES / 1024 / 1024} MB)`], status: 502 };
    const cancelBody = async () => { try { await res.body?.cancel(); } catch { /* already closed */ } };
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc || hop === MAX_REDIRECTS) { await cancelBody(); return { ok: false, errors: ["too many redirects"], status: 502 }; }
      let next: URL;
      try { next = new URL(loc, url); } catch { await cancelBody(); return { ok: false, errors: ["url redirected to an invalid address"], status: 502 }; }
      const checked = checkImportUrl(next.href);
      if (!checked.ok) { await cancelBody(); return { ok: false, errors: [checked.error], status: 400 }; }
      await cancelBody();
      url = checked.url;
      continue;
    }
    if (!res.ok) { await cancelBody(); return { ok: false, errors: [`the URL answered ${res.status}`], status: 502 }; }
    const declared = Number(res.headers.get("content-length") ?? "");
    if (Number.isFinite(declared) && declared > IMPORT_URL_MAX_BYTES) { await cancelBody(); return tooLarge; }
    let text: string;
    try {
      if (res.body && typeof res.body.getReader === "function") {
        // Stream with a running cap: abort (cancel) as soon as it is exceeded, never buffer unboundedly.
        const reader = res.body.getReader();
        const chunks: Uint8Array[] = [];
        let total = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > IMPORT_URL_MAX_BYTES) { try { await reader.cancel(); } catch { /* ignore */ } return tooLarge; }
          chunks.push(value);
        }
        const buf = new Uint8Array(total);
        let off = 0;
        for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
        text = new TextDecoder().decode(buf);
      } else {
        text = await res.text();
        if (new TextEncoder().encode(text).byteLength > IMPORT_URL_MAX_BYTES) return tooLarge;
      }
    } catch { return { ok: false, errors: ["the server closed the connection"], status: 502 }; }
    try { return { ok: true, value: JSON.parse(text) }; }
    catch { return { ok: false, errors: ["that URL did not return JSON"], status: 502 }; }
  }
  return { ok: false, errors: ["too many redirects"], status: 502 };
}
