// /preview/<projectId>/...: a reverse proxy from Graphview's authenticated server to one project's
// dev server on 127.0.0.1:<port>. The target host and port come only from server-side config, never
// from the request URL, and Graphview's own credentials are never forwarded.

/** RFC 9110 hop-by-hop headers: meaningful only between one client and one server. */
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
]);

/** Request headers that carry Graphview's (or the proxy's) identity: never handed to the dev server. */
const PRIVATE_REQUEST = new Set([
  "authorization", "cookie", "host", "tailscale-user-login", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
]);

/** Response headers not passed back: cookies would belong to Graphview's origin, and fetch already
 *  decoded the body, so the upstream length/encoding no longer describe what we return. */
const DROP_RESPONSE = new Set(["set-cookie", "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]);

const isPrivateRequestHeader = (name: string): boolean => PRIVATE_REQUEST.has(name) || name.startsWith("x-graphview-");

/** Cap on a forwarded request body: it is streamed, so this bounds memory, not just the response. */
const MAX_REQUEST_BYTES = 10 * 1024 * 1024;

const bodyTooLarge = () => new Response("request body too large for the preview proxy\n", { status: 413, headers: { "content-type": "text/plain; charset=utf-8" } });

/**
 * Pass a request body through, failing as soon as more than `max` bytes have gone by.
 * The body is never buffered whole: only one chunk at a time is in memory.
 */
function boundedBody(body: ReadableStream<Uint8Array>, max: number, onExceeded: () => void): ReadableStream<Uint8Array> {
  let seen = 0;
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      seen += chunk.byteLength;
      if (seen > max) { onExceeded(); controller.error(new Error("request body too large")); }
      else controller.enqueue(chunk);
    },
  }));
}

/** Keep redirects inside the portal instead of leaking the loopback origin to the browser. */
function rewriteLocation(location: string, port: number, prefix: string): string {
  try {
    const url = new URL(location, `http://127.0.0.1:${port}`);
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
    if (loopback && (url.port === String(port) || url.port === "")) return `${prefix}${url.pathname}${url.search}${url.hash}`;
  } catch { /* not a URL: leave it alone */ }
  return location;
}

/**
 * Forward one request to 127.0.0.1:<port>, under `prefix` (e.g. "/preview/<pid>").
 * The path is appended verbatim; only the configured loopback port is ever contacted.
 */
export async function proxyToDevServer(request: Request, port: number, prefix: string): Promise<Response> {
  const incoming = new URL(request.url);
  const rest = incoming.pathname.startsWith(prefix) ? incoming.pathname.slice(prefix.length) : incoming.pathname;
  // String concatenation (not new URL(rest, base)): a path starting with "//" must stay a path,
  // never become a protocol-relative host.
  const target = new URL(`http://127.0.0.1:${port}${rest.startsWith("/") ? rest : `/${rest}`}`);
  target.search = incoming.search;

  const headers = new Headers();
  for (const [name, value] of request.headers) {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || isPrivateRequestHeader(key)) continue;
    headers.set(key, value);
  }

  const method = request.method;
  // Reject a body that declares itself too large before reading any of it.
  if (Number(request.headers.get("content-length")) > MAX_REQUEST_BYTES) return bodyTooLarge();
  let exceeded = false;
  const body = method === "GET" || method === "HEAD" || request.body === null
    ? undefined
    : boundedBody(request.body, MAX_REQUEST_BYTES, () => { exceeded = true; });
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method, headers, body, redirect: "manual", signal: request.signal,
      ...(body ? { duplex: "half" } : {}),
    } as RequestInit);
  } catch {
    // A chunked body that crossed the cap aborts the fetch; report that, not a dead dev server.
    if (exceeded) return bodyTooLarge();
    return new Response(`the dev server is not reachable on 127.0.0.1:${port}\n`, { status: 502, headers: { "content-type": "text/plain; charset=utf-8" } });
  }

  const out = new Headers();
  upstream.headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (HOP_BY_HOP.has(key) || DROP_RESPONSE.has(key)) return;
    out.set(key, key === "location" ? rewriteLocation(value, port, prefix) : value);
  });
  return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers: out });
}
