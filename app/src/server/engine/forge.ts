// Cross-forge PR backend seam (docs/container-isolation.md §5). GitHub keeps the
// existing gh adapter; GitLab and Gitea speak their REST APIs through forgeRequest.
import {
  createPr as createGitHubPr,
  findGraphPr,
  mergePr as mergeGitHubPr,
  systemGhRunner,
  waitForMergeability,
  type GhRunner,
  type GraphPullRequest,
} from "./github.ts";
import { systemGitRunner, type GitRunner } from "./gitflow.ts";

export type { GraphPullRequest } from "./github.ts";
export type ErrorResult = { ok: false; error: string };

export type ForgeKind = "github" | "gitlab" | "gitea";
/** What settings can select: a forge, "auto", or no remote at all. */
export type ForgeSelection = "auto" | ForgeKind | "local";

export interface ForgeOrigin {
  kind: ForgeKind;
  /** host[:port], userinfo stripped. */
  authority: string;
  /** scheme://authority[/subpath] */
  webBase: string;
  /** webBase + /api/v4 (GitLab) or /api/v1 (Gitea); webBase for GitHub. */
  apiBase: string;
  /** GitLab: full nested path; Gitea/GitHub: owner/repo. */
  project: string;
}

export interface ForgeBackend {
  kind: ForgeKind;
  origin: ForgeOrigin;
  findPr(a: { base: string; head: string; sha: string }): Promise<{ ok: true; pr?: GraphPullRequest } | ErrorResult>;
  createPr(a: { base: string; head: string; title: string; body: string }): Promise<{ ok: true; number: number; url: string } | ErrorResult>;
  waitMergeable(a: { number: number; sha: string; signal?: AbortSignal; pollMs?: number }): Promise<{ ok: true; merged?: string } | ErrorResult>;
  mergePr(a: { number: number; expectedHead: string; signal?: AbortSignal }): Promise<{ ok: true; sha: string } | ErrorResult>;
}

export type ForgeTokenProvider = (kind: ForgeKind, authority: string) => Promise<string | undefined>;
export type ForgeFetch = typeof fetch;

const API_PATH: Record<ForgeKind, string> = { github: "", gitlab: "/api/v4", gitea: "/api/v1" };
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
const AUTHORITY = /^(?:[A-Za-z0-9-]+\.)*[A-Za-z0-9-]+(?::\d{1,5})?$/;

function parseRemote(url: string): { scheme: "http" | "https"; authority: string; path: string } | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (!trimmed.includes("://")) {
    // scp-like: [user@]host:path (git never puts a port here)
    const scp = /^(?:[^@/]+@)?([^:/]+):(.+)$/.exec(trimmed);
    return scp ? { scheme: "https", authority: scp[1]!, path: scp[2]! } : null;
  }
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return null; }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "ssh:") return null;
  if (!parsed.hostname) return null;
  // An ssh:// port is the SSH port, not the forge's HTTP port: drop it and use the
  // scheme's default (443/80). An explicit http(s) remote keeps its port.
  const keepPort = parsed.protocol !== "ssh:" && parsed.port;
  // URL.hostname drops userinfo, so an embedded password can never reach the result.
  return {
    scheme: parsed.protocol === "http:" ? "http" : "https",
    authority: keepPort ? `${parsed.hostname}:${parsed.port}` : parsed.hostname,
    path: parsed.pathname,
  };
}

/**
 * Parse a git remote URL for one forge. GitLab keeps every path segment (nested
 * groups); Gitea/GitHub take the last two and treat leading segments as a web
 * subpath. Rejects ".", "..", encoded separators and any segment outside
 * [A-Za-z0-9_.-].
 */
export function parseForgeOrigin(url: string, kind: ForgeKind): ForgeOrigin | null {
  const remote = parseRemote(url);
  if (!remote || !AUTHORITY.test(remote.authority)) return null;
  const segments = remote.path.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const last = segments[segments.length - 1]!;
  if (last.toLowerCase().endsWith(".git")) segments[segments.length - 1] = last.slice(0, -4);
  if (!segments.every((segment) => segment.length > 0 && segment !== "." && segment !== ".." && SEGMENT.test(segment))) return null;
  const subpath = kind === "gitlab" ? [] : segments.slice(0, -2);
  const project = (kind === "gitlab" ? segments : segments.slice(-2)).join("/");
  const webBase = `${remote.scheme}://${remote.authority}${subpath.length ? `/${subpath.join("/")}` : ""}`;
  return { kind, authority: remote.authority, webBase, apiBase: `${webBase}${API_PATH[kind]}`, project };
}

const FORGE_TIMEOUT_MS = 15_000;
const FORGE_MAX_BODY = 1_000_000;

export type ForgeHttpResult =
  | { ok: true; status: number; text: string }
  | { ok: false; error: string; status?: number };

/** Keep error text bounded and free of the token. */
function scrubToken(text: string, token?: string): string {
  const out = token ? text.split(token).join("[redacted]") : text;
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

/** Read a body while enforcing the byte cap, so an endless response cannot be buffered. */
async function readCapped(response: Response, maxBytes: number): Promise<{ ok: true; text: string } | ErrorResult> {
  if (!response.body) return { ok: true, text: "" };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts: string[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        return { ok: false, error: "forge response is too large" };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return { ok: true, text: parts.join("") };
  } catch (err) {
    return { ok: false, error: `cannot read the forge response: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * The one HTTP entry point for REST forges: manual redirects (a 3xx cannot
 * forward the token), a 15 s timeout, a response-size cap and token-free errors.
 * The token only ever goes in a header.
 */
export async function forgeRequest(args: {
  fetch: ForgeFetch;
  url: string;
  method?: string;
  token?: string;
  tokenHeader?: "private-token" | "bearer";
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<ForgeHttpResult> {
  const timeoutMs = args.timeoutMs ?? FORGE_TIMEOUT_MS;
  const headers: Record<string, string> = { accept: "application/json" };
  if (args.body !== undefined) headers["content-type"] = "application/json";
  if (args.token) {
    if (args.tokenHeader === "bearer") headers.authorization = `Bearer ${args.token}`;
    else headers["private-token"] = args.token;
  }
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = args.signal ? AbortSignal.any([args.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await args.fetch(args.url, {
      method: args.method ?? "GET",
      headers,
      body: args.body === undefined ? undefined : JSON.stringify(args.body),
      redirect: "manual",
      signal,
    });
  } catch (err) {
    const timedOut = err instanceof Error && err.name === "TimeoutError";
    const message = timedOut
      ? `timed out after ${timeoutMs}ms`
      : args.signal?.aborted
        ? "request aborted"
        : `request failed: ${err instanceof Error ? err.message : String(err)}`;
    return { ok: false, error: scrubToken(message, args.token) };
  }
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, status: response.status, error: `forge redirected (HTTP ${response.status}); redirects are not followed` };
  }
  if (!response.ok) {
    const read = await readCapped(response, args.maxBytes ?? FORGE_MAX_BODY);
    const detail = read.ok ? read.text.slice(0, 300) : "";
    const base = response.status === 401 || response.status === 403 || response.status === 404
      ? `forge rejected the request (HTTP ${response.status}); check the token and its scopes`
      : response.status === 429 || response.status >= 500
        ? `forge is unavailable (HTTP ${response.status}); retry later`
        : `forge request failed (HTTP ${response.status})`;
    return { ok: false, status: response.status, error: scrubToken(detail ? `${base}: ${detail}` : base, args.token) };
  }
  const body = await readCapped(response, args.maxBytes ?? FORGE_MAX_BODY);
  if (!body.ok) return { ok: false, error: scrubToken(body.error, args.token) };
  return { ok: true, status: response.status, text: body.text };
}

export function forgeJson(result: { text: string }, what: string): { ok: true; value: unknown } | ErrorResult {
  try { return { ok: true, value: JSON.parse(result.text) }; }
  catch { return { ok: false, error: `cannot read ${what}: the forge returned non-JSON` }; }
}

export function forgeSha(value: unknown): string | null {
  return typeof value === "string" && /^[0-9a-f]{40,64}$/i.test(value) ? value : null;
}

export function forgeNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** A forge-supplied URL is only trusted inside the origin's own web base. */
export function forgeUrl(value: unknown, webBase: string): string | null {
  return typeof value === "string" && (value === webBase || value.startsWith(`${webBase}/`)) ? value : null;
}

/** GitHub adapter over the existing, tested gh functions. */
export function createGitHubBackend(args: { origin: ForgeOrigin; hostRepo: string; runner?: GhRunner }): ForgeBackend {
  const { origin, hostRepo } = args;
  const runner = args.runner ?? systemGhRunner;
  return {
    kind: "github",
    origin,
    findPr: (a) => findGraphPr({ hostRepo, ...a, runner }),
    createPr: (a) => createGitHubPr({ hostRepo, ...a, runner }),
    waitMergeable: (a) => waitForMergeability({ hostRepo, ...a, runner }),
    mergePr: (a) => mergeGitHubPr({ hostRepo, ...a, runner }),
  };
}

export type ForgeDetection =
  | { ok: true; backend: ForgeBackend | null; reason?: string }
  | { ok: false; error: string };

/**
 * Resolve the PR backend once per run (design §4). "local" never goes remote;
 * an explicit forge fails closed; "auto" uses a known host or the single saved
 * token for the origin, and never probes an unknown host.
 */
export async function detectForge(args: {
  hostRepo: string;
  selection: ForgeSelection;
  gitRunner?: GitRunner;
  ghRunner?: GhRunner;
  tokenProvider?: ForgeTokenProvider;
  /** Optional live auth check; presence-only when omitted. */
  checkToken?: (origin: ForgeOrigin, token: string) => Promise<{ ok: boolean; error?: string }>;
  fetch?: ForgeFetch;
  pollMs?: number;
}): Promise<ForgeDetection> {
  const { hostRepo, selection, gitRunner = systemGitRunner, ghRunner = systemGhRunner, tokenProvider, fetch = globalThis.fetch, pollMs } = args;
  if (selection === "local") return { ok: true, backend: null, reason: "prBackend is local" };

  const remote = await gitRunner(["remote", "get-url", "origin"], hostRepo);
  if (!remote.ok) {
    const reason = "origin is not a supported forge repository";
    return selection === "auto" ? { ok: true, backend: null, reason } : { ok: false, error: reason };
  }
  const url = remote.stdout.trim();
  const tokenFor = async (kind: ForgeKind, authority: string): Promise<string | undefined> => {
    if (!tokenProvider) return undefined;
    return await tokenProvider(kind, authority);
  };
  const build = async (origin: ForgeOrigin): Promise<ForgeDetection> => {
    if (origin.kind === "github") {
      const auth = await ghRunner(["auth", "status"], { cwd: hostRepo });
      if (!auth.ok) {
        const reason = `gh auth status failed: ${auth.stderr.trim() || auth.stdout.trim()}`;
        return selection === "auto" ? { ok: true, backend: null, reason } : { ok: false, error: reason };
      }
      return { ok: true, backend: createGitHubBackend({ origin, hostRepo, runner: ghRunner }) };
    }
    const token = await tokenFor(origin.kind, origin.authority);
    if (!token) {
      const reason = `no ${origin.kind} token for ${origin.authority}`;
      return selection === "auto" ? { ok: true, backend: null, reason } : { ok: false, error: reason };
    }
    if (args.checkToken) {
      const check = await args.checkToken(origin, token);
      if (!check.ok) return { ok: false, error: check.error ?? `forge rejected the ${origin.kind} token` };
    }
    const backend = origin.kind === "gitlab"
      ? (await import("./forge-gitlab.ts")).createGitLabBackend({ origin, token, fetch, pollMs })
      : (await import("./forge-gitea.ts")).createGiteaBackend({ origin, token, fetch, pollMs, hostRepo, gitRunner });
    return { ok: true, backend };
  };

  if (selection !== "auto") {
    const origin = parseForgeOrigin(url, selection);
    if (!origin) return { ok: false, error: `origin is not a ${selection} repository` };
    return build(origin);
  }

  // Any forge kind parses the authority the same way; use github as the probe.
  const probe = parseForgeOrigin(url, "github");
  if (!probe) return { ok: true, backend: null, reason: "origin is not a supported forge repository" };
  const authority = probe.authority.toLowerCase();
  const known: ForgeKind | null = authority === "github.com" ? "github" : authority === "gitlab.com" ? "gitlab" : authority === "gitea.com" ? "gitea" : null;
  if (known) {
    const origin = parseForgeOrigin(url, known);
    return origin ? build(origin) : { ok: true, backend: null, reason: "origin is not a supported forge repository" };
  }
  const kinds: ForgeKind[] = ["github", "gitlab", "gitea"];
  const tokens = await Promise.all(kinds.map((kind) => tokenFor(kind, probe.authority)));
  const saved = kinds.filter((_, index) => tokens[index]);
  if (saved.length !== 1) return { ok: true, backend: null, reason: "origin host is unknown and no single forge token is saved" };
  const origin = parseForgeOrigin(url, saved[0]!);
  return origin ? build(origin) : { ok: true, backend: null, reason: "origin is not a supported forge repository" };
}
