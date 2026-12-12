// Host-side browser verification for `output.verify`: one Chromium per capture, locked to the node's own origin,
// driven through an injectable seam so tests and CI without Chromium can run the engine.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext } from "playwright-core";
import { projectDataDir } from "./paths.ts";
import { inspectLane, type LaneInspection } from "./podman.ts";
import { runSettings } from "./settings.ts";
import { GRAPH_NAME_RE } from "./titles.ts";

/** The `output.verify` contract. shared/types.ts will own the canonical type with the tool wiring. */
export interface BrowserVerifySpec {
  /** Container port (must be published) or host port, 1024..65535. */
  port: number;
  /** Path and query only; must start "/". Defaults to "/". */
  path?: string;
  refs?: string[];
  criteria?: string;
  viewport?: { width: number; height: number };
  waitFor?: string;
  fullPage?: boolean;
  expectText?: string;
  allowConsoleErrors?: boolean;
}

export const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;

/** What a capture reports deterministically; the judge verdict is assembled separately. */
export interface DeterministicResult {
  status?: number;
  title?: string;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  blockedRequests: number;
  /** Requests or responses seen outside the target origin (the lock refused them; a leak shows here too). */
  offOriginRequests: string[];
  expectTextOk?: boolean;
}

export type VerifyErrorKind = "target-unreachable" | "ref-missing" | "ref-not-image" | "browser-unavailable" | "timeout";

export interface CaptureOutcome {
  /** PNG bytes; a partial screenshot is kept even when navigation failed. */
  screenshot?: Uint8Array;
  deterministic: DeterministicResult;
  /** The full final URL (origin included), so an escape is visible to the caller. */
  finalUrl?: string;
  errorKind?: VerifyErrorKind;
  error?: string;
}

export interface VerifyTarget { origin: string; path: string; url: string }

/** Where the verified app runs: a container lane (port mapped) or the host itself. */
export type VerifyScope = { kind: "container"; lane: string } | { kind: "host" };

export interface CaptureInput {
  target: VerifyTarget;
  spec: BrowserVerifySpec;
  timeoutMs: number;
  /** URLs the origin lock refused: their failed loads are the lock's doing, not the app's. */
  blockedUrls?: ReadonlySet<string>;
  /** Navigation targets the origin lock refused: an escape attempt, which fails the verdict. */
  blockedNavigations?: () => ReadonlySet<string>;
  /** Every URL the origin lock was asked about, read live; anything outside the origin that is NOT here escaped it. */
  seenUrls?: () => ReadonlySet<string>;
  signal?: AbortSignal;
}

export interface LaunchOptions {
  executablePath?: string;
  args: string[];
  env: Record<string, string>;
}

/** The browser seam. The Playwright implementation is below; tests inject a fake. */
export interface BrowserDriver {
  launch(opts: LaunchOptions): Promise<Browser>;
  newContext(browser: Browser, opts: { viewport: { width: number; height: number }; proxy?: string }): Promise<BrowserContext>;
  capture(context: BrowserContext, input: CaptureInput): Promise<CaptureOutcome>;
}

// ---- pure helpers --------------------------------------------------------------------------------------------

const PATH_MAX = 2000;

/**
 * Why `p` is not a safe target path, or null. Path and query only: a value that parses as another host (absolute
 * URL, protocol-relative `//host`, backslash variant) or carries userinfo or a fragment is refused.
 */
export function verifyPathProblem(p: unknown): string | null {
  if (p === undefined) return null;
  if (typeof p !== "string") return "path must be a string";
  if (!p.startsWith("/")) return `path ${JSON.stringify(p)} must start with "/"`;
  if (p.length > PATH_MAX) return `path is longer than ${PATH_MAX} characters`;
  let u: URL;
  try {
    u = new URL(p, "http://target.invalid");
  } catch {
    return `path ${JSON.stringify(p)} is not a valid URL path`;
  }
  if (u.origin !== "http://target.invalid") return `path ${JSON.stringify(p)} must not name a host, scheme or userinfo`;
  if (u.username || u.password) return `path ${JSON.stringify(p)} must not carry userinfo`;
  if (u.hash) return `path ${JSON.stringify(p)} must not carry a fragment`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(p)) return "path must not contain control characters";
  return null;
}

/** The validated path with the "/" default; throws on a bad one. */
export function normalizeVerifyPath(p: string | undefined): string {
  const problem = verifyPathProblem(p);
  if (problem) throw new Error(problem);
  return p ?? "/";
}

/**
 * The origin allowlist: the target origin itself, plus data: and blob: documents the page creates itself.
 * Everything else (another loopback port, the LAN, file:, Graphview's own API) is refused. Hosts are compared
 * as URL strings, so DNS rebinding cannot widen this.
 */
export function requestAllowed(rawUrl: string, targetOrigin: string): boolean {
  if (/^(data|blob):/i.test(rawUrl)) return true;
  let u: URL;
  let t: URL;
  try { u = new URL(rawUrl); t = new URL(targetOrigin); } catch { return false; }
  if (u.protocol === "ws:" || u.protocol === "wss:") {
    return u.host === t.host && (u.protocol === "ws:" ? t.protocol === "http:" : t.protocol === "https:");
  }
  return u.origin === t.origin;
}

function checkPort(port: number): void {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error(`port ${String(port)} must be an integer 1024..65535`);
}

/**
 * The target URL is always server-constructed: http://127.0.0.1:<hostPort><path>. A container port is resolved
 * from a fresh lane inspection (the host port is never stored); a host port is used as is.
 */
export async function resolveTarget(
  port: number, scope: VerifyScope, path?: string,
  inspect: (name: string) => Promise<LaneInspection> = inspectLane,
): Promise<VerifyTarget> {
  checkPort(port);
  const p = normalizeVerifyPath(path);
  let hostPort = port;
  if (scope.kind === "container") {
    const lane = await inspect(scope.lane);
    const published = lane.published.filter((x) => x.hostPort !== null);
    const hit = published.find((x) => x.containerPort === port);
    if (!hit?.hostPort) {
      const list = published.map((x) => `${x.containerPort}->${x.hostPort}`).join(", ") || "(none)";
      throw new Error(`container port ${port} is not published by lane "${scope.lane}" (published: ${list}); start your dev server on 0.0.0.0:${port}`);
    }
    hostPort = hit.hostPort;
  }
  const origin = `http://127.0.0.1:${hostPort}`;
  return { origin, path: p, url: origin + p };
}

// ---- origin lock ---------------------------------------------------------------------------------------------

export interface OriginLock {
  /** The proxy every browser request must use (loopback included). */
  proxyUrl: string;
  /** Intercept the page's own requests too, so a direct off-origin load (https included) is answered quietly. */
  attach: (context: Pick<BrowserContext, "route">) => Promise<void>;
  blockedRequests: () => number;
  /** The URLs the lock refused, so a page-level "outside the origin" listener does not blame them on the app. */
  blockedUrls: () => ReadonlySet<string>;
  /** Navigation targets the lock refused: the page tried to leave the origin, which fails the verdict. */
  blockedNavigations: () => ReadonlySet<string>;
  /** Every URL the lock was asked about. */
  seenUrls: () => ReadonlySet<string>;
  close: () => Promise<void>;
}

/** The neutral page a refused navigation gets, so Chromium reports no ERR_ABORTED call log. */
const BLOCKED_PAGE = '<!doctype html><meta charset="utf-8"><link rel="icon" href="data:,"><title>Blocked</title><p>This navigation was blocked: it leaves the verified origin.</p>';

function refuse(res: ServerResponse, navigation: boolean): void {
  if (navigation) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(BLOCKED_PAGE);
  } else {
    // An empty 204: a blocked subresource is not a page failure, and the counter records the refusal.
    res.writeHead(204);
    res.end();
  }
}

/** Chromium marks renderer requests (the page's own) with Sec-Fetch; browser-internal traffic has none. */
function pageInitiated(req: IncomingMessage): boolean {
  return req.headers["sec-fetch-mode"] !== undefined || req.headers["sec-fetch-dest"] !== undefined;
}

function isNavigation(req: IncomingMessage): boolean {
  return req.headers["sec-fetch-mode"] === "navigate" || req.headers["sec-fetch-dest"] === "document";
}

function splitAuthority(authority: string | undefined): { host: string; port: number } | null {
  try {
    const u = new URL(`http://${authority ?? ""}`);
    return u.hostname ? { host: u.hostname, port: Number(u.port || 80) } : null;
  } catch { return null; }
}

/**
 * The origin lock is a filtering HTTP proxy in front of Chromium (a route handler only sees the first URL of a
 * redirect chain, so a browser-followed hop escaped it). Every request the browser makes, redirect hops included,
 * passes through the allowlist, while the browser still owns redirect semantics, cookies and the final page
 * URL/base URL. A route layer answers the page's direct off-origin loads quietly (an https one would otherwise
 * CONNECT-fail and log a console error); redirect hops, which the route layer never sees, are refused by the proxy.
 */
export interface OriginLockOptions {
  /** A real browser also makes background CONNECTs: record only the ones a redirect hop led to. */
  browser?: boolean;
}

export async function lockOrigin(targetOrigin: string, opts: OriginLockOptions = {}): Promise<OriginLock> {
  let blocked = 0;
  const blockedUrls = new Set<string>();
  const blockedNavigations = new Set<string>();
  const seenUrls = new Set<string>();
  const see = (url: string) => { seenUrls.add(url); return url; };
  const block = (url: string, navigation: boolean) => {
    blocked++;
    blockedUrls.add(url);
    if (navigation) blockedNavigations.add(url);
  };

  const redirectHosts = new Set<string>();
  const forward = (req: IncomingMessage, res: ServerResponse) => {
    let u: URL;
    try { u = new URL(req.url ?? ""); } catch { res.writeHead(400); res.end(); return; }
    const url = see(u.href);
    const navigation = isNavigation(req);
    if (!requestAllowed(url, targetOrigin)) {
      if (pageInitiated(req)) block(url, navigation);
      refuse(res, navigation);
      req.resume();
      return;
    }
    const headers: Record<string, string | string[] | undefined> = { ...req.headers, host: u.host };
    delete headers["proxy-connection"];
    const upstream = httpRequest({
      hostname: u.hostname, port: u.port || 80, path: u.pathname + u.search, method: req.method, headers,
    }, (up) => {
      // A redirect hop to https never reaches the route layer; remember where the browser is being sent so the
      // CONNECT it makes next can be told apart from Chromium's own background CONNECTs.
      if (typeof up.headers.location === "string") {
        try { redirectHosts.add(new URL(up.headers.location, url).host); } catch { /* the browser rejects it */ }
      }
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res);
    });
    upstream.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    // A client that resets mid-request must not leave the upstream request open.
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  };

  const server = createServer(forward);
  // WebSockets are tunnelled with CONNECT: only the target origin may be reached. A refused CONNECT is recorded
  // like any other block (an https redirect hop only appears here, never at the route layer).
  server.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) => {
    let upstream: Socket | undefined;
    // The client (Chromium) can reset the connection at any moment, including right after a refused CONNECT:
    // an unhandled 'error' here would take down the whole server.
    socket.on("error", () => { upstream?.destroy(); socket.destroy(); });
    const authority = splitAuthority(req.url);
    const url = authority ? `https://${authority.host}:${authority.port}/` : undefined;
    // In a browser, Chromium's own background services also CONNECT through the proxy; only a hop it was
    // redirected to is a page attempt. Without a browser (a direct proxy probe) every refused CONNECT counts.
    const pageConnect = url !== undefined && (!opts.browser || redirectHosts.has(new URL(url).host));
    if (!authority || !requestAllowed(`http://${authority.host}:${authority.port}/`, targetOrigin)) {
      if (url && pageConnect) block(url, true);
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    upstream = netConnect(authority.port, authority.host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream!.write(head);
      upstream!.pipe(socket);
      socket.pipe(upstream!);
    });
    upstream.on("error", () => socket.destroy());
  });
  // A client that sends garbage or resets mid-request must not surface as an unhandled socket error.
  server.on("clientError", (_error, socket) => {
    socket.on("error", () => {});
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    else socket.destroy();
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  const port = (server.address() as AddressInfo).port;
  // The route layer sees the first URL of every page request (https included): answer off-origin ones locally,
  // and let on-origin ones go on to the proxy, which checks every redirect hop below the browser.
  const attach = async (context: Pick<BrowserContext, "route">) => {
    await context.route("**/*", async (route) => {
      const request = route.request();
      const url = see(request.url());
      const navigation = request.isNavigationRequest();
      if (requestAllowed(url, targetOrigin)) { await route.continue().catch(() => {}); return; }
      block(url, navigation);
      if (navigation) {
        await route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: BLOCKED_PAGE }).catch(() => {});
      } else {
        await route.fulfill({ status: 204, body: "" }).catch(() => {});
      }
    });
  };
  return {
    proxyUrl: `http://127.0.0.1:${port}`,
    attach,
    blockedRequests: () => blocked,
    blockedUrls: () => blockedUrls,
    blockedNavigations: () => blockedNavigations,
    seenUrls: () => seenUrls,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}

// ---- capture -------------------------------------------------------------------------------------------------

const MAX_ERRORS = 20;
const MAX_ERROR_CHARS = 500;

function pushCapped(list: string[], text: string): void {
  if (list.length < MAX_ERRORS) list.push(text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text);
}

/** Playwright errors carry a multi-line "Call log:" with ANSI colour; the verdict wants the one-line reason. */
function cleanCallLog(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, "").split(/\n\s*Call log:/i)[0]!.trim();
}

const emptyDeterministic = (): DeterministicResult =>
  ({ consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: 0, offOriginRequests: [] });

/** The Playwright capture: navigate, wait, collect errors, read the text, screenshot (also on failure). */
async function capturePage(page: import("playwright-core").Page, input: CaptureInput): Promise<CaptureOutcome> {
  const { target, spec, timeoutMs } = input;
  const deterministic = emptyDeterministic();
  page.on("console", (m) => { if (m.type() === "error") pushCapped(deterministic.consoleErrors, m.text()); });
  page.on("pageerror", (e) => pushCapped(deterministic.pageErrors, e.message));
  page.on("requestfailed", (r) => {
    if (input.blockedUrls?.has(r.url())) return;
    pushCapped(deterministic.failedRequests, `${r.method()} ${r.url()}${r.failure()?.errorText ? ` (${r.failure()!.errorText})` : ""}`);
  });
  // The proxy is the lock, but a redirect followed below it would only show up here: record it as a failure.
  // A URL the lock saw (and refused) is the lock's doing; one it never saw is an escape. The lock records as it
  // runs, so only the response event is judged (a refused request is always answered), deduped by URL.
  const judged = new Set<string>();
  const offOrigin = (url: string) => {
    if (judged.has(url)) return;
    judged.add(url);
    if (input.seenUrls?.().has(url)) return;
    if (!requestAllowed(url, target.origin)) pushCapped(deterministic.offOriginRequests, url);
  };
  page.on("response", (r) => offOrigin(r.url()));
  let errorKind: VerifyErrorKind | undefined;
  let error: string | undefined;
  // The signal closes the page, which rejects the navigation at once instead of at the next timeout.
  const onAbort = () => { void page.close().catch(() => {}); };
  input.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (input.signal?.aborted) throw new Error("aborted");
    const response = await page.goto(target.url, { waitUntil: "networkidle", timeout: timeoutMs });
    deterministic.status = response?.status();
    if (spec.waitFor) await page.waitForSelector(spec.waitFor, { timeout: timeoutMs });
  } catch (e) {
    const blockedNav = [...(input.blockedNavigations?.() ?? [])];
    if (blockedNav.length) {
      // The lock answered the navigation itself; the target was reachable, the page tried to leave it.
      error = `the page tried to navigate to ${blockedNav[0]}, outside ${target.origin}`;
    } else {
      error = input.signal?.aborted ? "aborted" : cleanCallLog((e as Error).message);
      errorKind = /timeout|aborted/i.test(error) ? "timeout" : "target-unreachable";
    }
  } finally {
    input.signal?.removeEventListener("abort", onAbort);
  }
  const finalUrl = page.url();
  // The lock should have kept the page on the target origin; if a navigation escaped it, that is a failure.
  if (finalUrl && finalUrl !== "about:blank" && !requestAllowed(finalUrl, target.origin) && !input.seenUrls?.().has(finalUrl)) {
    pushCapped(deterministic.offOriginRequests, finalUrl);
    error ??= `the page navigated to ${finalUrl}, outside ${target.origin}`;
  }
  // A refused navigation is an escape attempt, not a CDN reference: it fails even though the lock answered it.
  const blockedNav = [...(input.blockedNavigations?.() ?? [])];
  if (blockedNav.length) error ??= `the page tried to navigate to ${blockedNav[0]}, outside ${target.origin}`;
  try {
    deterministic.title = await page.title();
    if (spec.expectText !== undefined) {
      const text = await page.evaluate(() => document.body?.innerText ?? "");
      deterministic.expectTextOk = text.includes(spec.expectText);
    }
  } catch { /* the page may have crashed; the deterministic fields we have are enough */ }
  let screenshot: Uint8Array | undefined;
  try {
    screenshot = new Uint8Array(await page.screenshot({ type: "png", fullPage: spec.fullPage ?? false, timeout: timeoutMs }));
  } catch { /* no screenshot is better than no outcome */ }
  return {
    ...(screenshot ? { screenshot } : {}),
    deterministic,
    ...(finalUrl ? { finalUrl } : {}),
    ...(errorKind ? { errorKind } : {}),
    ...(error ? { error } : {}),
  };
}

// ---- verdict assembly ----------------------------------------------------------------------------------------

export interface VerifyVerdict { verdict: "pass" | "fail" | "error"; reasons: string[] }

/**
 * Deterministic verdict: HTTP error, console/page error, an off-origin request, or a missing expected text fails;
 * infrastructure errors hold. Blocked requests alone do not fail: the app may merely reference a CDN, and the count
 * is reported for the judge (a blocked navigation arrives as outcome.error). The lock answers refusals locally, so
 * they leave no console error.
 */
export function assembleVerdict(
  outcome: CaptureOutcome, spec: Pick<BrowserVerifySpec, "expectText" | "allowConsoleErrors">,
): VerifyVerdict {
  const reasons: string[] = [];
  if (outcome.error) reasons.push(outcome.error);
  const d = outcome.deterministic;
  if (d.status !== undefined && d.status >= 400) reasons.push(`the page answered HTTP ${d.status}`);
  if (!spec.allowConsoleErrors) {
    for (const e of d.consoleErrors) reasons.push(`console error: ${e}`);
    for (const e of d.pageErrors) reasons.push(`page error: ${e}`);
  }
  for (const u of d.offOriginRequests) reasons.push(`request outside the target origin: ${u}`);
  if (d.expectTextOk === false) reasons.push(`the page text does not contain ${JSON.stringify(spec.expectText)}`);
  if (!reasons.length) return { verdict: "pass", reasons: [] };
  return { verdict: outcome.errorKind === "browser-unavailable" ? "error" : "fail", reasons };
}

// ---- the Chromium driver -------------------------------------------------------------------------------------

/** Launch hygiene: no GPU, no scrollbars, no audio, no first-run, small /dev/shm. Headless comes from Playwright. */
export const BASE_LAUNCH_ARGS: readonly string[] = [
  "--disable-gpu", "--hide-scrollbars", "--mute-audio", "--no-first-run", "--disable-dev-shm-usage",
];

export class BrowserUnavailableError extends Error {}

/** The Chromium binary: GRAPHVIEW_CHROMIUM_PATH, else the first usual name on PATH, else null. Pure for tests. */
export function findChromium(
  env: { GRAPHVIEW_CHROMIUM_PATH?: string; PATH?: string } = process.env,
  exists: (p: string) => boolean = existsSync,
): string | null {
  if (env.GRAPHVIEW_CHROMIUM_PATH) return env.GRAPHVIEW_CHROMIUM_PATH;
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!dir) continue;
    for (const name of ["chromium", "chromium-browser", "google-chrome-stable"]) {
      const p = join(dir, name);
      if (exists(p)) return p;
    }
  }
  return null;
}

export const playwrightDriver: BrowserDriver = {
  async launch(opts) {
    const executablePath = opts.executablePath ?? findChromium() ?? chromium.executablePath();
    return chromium.launch({ executablePath, headless: true, args: opts.args, env: opts.env });
  },
  newContext(browser, opts) {
    return browser.newContext({
      viewport: opts.viewport, serviceWorkers: "block", acceptDownloads: false,
      // Force even loopback through the origin-lock proxy (Chromium bypasses proxies for localhost by default).
      ...(opts.proxy ? { proxy: { server: opts.proxy, bypass: "<-loopback>" } } : {}),
    });
  },
  async capture(context, input) {
    const page = await context.newPage();
    try {
      return await capturePage(page, input);
    } finally {
      await page.close().catch(() => {});
    }
  },
};

// ---- the capture run -----------------------------------------------------------------------------------------

export interface VerifyRunOptions {
  projectDir: string;
  graph: string;
  scope: VerifyScope;
  spec: BrowserVerifySpec;
  /** Injected driver (tests); defaults to Playwright/Chromium. */
  verifyRunner?: BrowserDriver;
  /** Injected lane inspector; defaults to inspectLane. */
  inspect?: (name: string) => Promise<LaneInspection>;
  /** Capture timeout; defaults to the global `verifyTimeoutSec` run setting. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface VerifyRunResult extends CaptureOutcome {
  target?: VerifyTarget;
  verdict: VerifyVerdict;
}

/** Profiles (and half-written evidence) younger than this may belong to a live capture: a sweep never touches them. */
export const SWEEP_MIN_AGE_MS = 60 * 60 * 1000;

/**
 * One browser verification: resolve the target, launch an ephemeral Chromium, lock the origin, capture, and always
 * close the browser and remove the profile. Never throws for a bad target or a missing browser: that is a verdict.
 */
export async function runBrowserVerify(opts: VerifyRunOptions): Promise<VerifyRunResult> {
  const timeoutMs = opts.timeoutMs ?? runSettings().verifyTimeoutSec * 1000;
  const driver = opts.verifyRunner ?? playwrightDriver;
  let target: VerifyTarget;
  try {
    target = await resolveTarget(opts.spec.port, opts.scope, opts.spec.path, opts.inspect);
  } catch (e) {
    const outcome: CaptureOutcome = { deterministic: emptyDeterministic(), errorKind: "target-unreachable", error: (e as Error).message };
    return { ...outcome, verdict: assembleVerdict(outcome, opts.spec) };
  }
  // The graph name comes from run state, but it is joined into a path a sweep rm -rf's: validate it like evidenceDir.
  if (!GRAPH_NAME_RE.test(opts.graph)) {
    const outcome: CaptureOutcome = { deterministic: emptyDeterministic(), error: `bad graph name ${JSON.stringify(opts.graph)}` };
    return { ...outcome, target, verdict: assembleVerdict(outcome, opts.spec) };
  }
  const profile = join(projectDataDir(opts.projectDir), "graphs", opts.graph, `browser-profile-${randomUUID()}`);
  let browser: Browser | undefined;
  let lock: OriginLock | undefined;
  try {
    await mkdir(profile, { recursive: true, mode: 0o700 });
    lock = await lockOrigin(target.origin, { browser: true });
    browser = await driver.launch({
      args: [...BASE_LAUNCH_ARGS],
      env: { PATH: process.env.PATH ?? "", HOME: profile, LANG: process.env.LANG ?? "C.UTF-8" },
    });
    const context = await driver.newContext(browser, { viewport: opts.spec.viewport ?? DEFAULT_VIEWPORT, proxy: lock.proxyUrl });
    await lock.attach(context);
    const outcome = await driver.capture(context, {
      target, spec: opts.spec, timeoutMs, blockedUrls: lock.blockedUrls(), blockedNavigations: lock.blockedNavigations,
      seenUrls: lock.seenUrls, ...(opts.signal ? { signal: opts.signal } : {}),
    });
    outcome.deterministic.blockedRequests = lock.blockedRequests();
    return { ...outcome, target, verdict: assembleVerdict(outcome, opts.spec) };
  } catch (e) {
    const unavailable = e instanceof BrowserUnavailableError ||
      /executable doesn't exist|no chromium|browser was not found/i.test((e as Error).message);
    const outcome: CaptureOutcome = {
      deterministic: emptyDeterministic(),
      ...(unavailable ? { errorKind: "browser-unavailable" as const } : {}),
      error: cleanCallLog((e as Error).message),
    };
    return { ...outcome, target, verdict: assembleVerdict(outcome, opts.spec) };
  } finally {
    await browser?.close().catch(() => {});
    await lock?.close().catch(() => {});
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Startup sweep: remove browser profiles a crash left behind. Call it only at process start, before any capture
 * runs; the age threshold is the second guard, so a profile a live capture still owns survives either way.
 */
export async function sweepBrowserProfiles(projectDir: string, graph: string, minAgeMs = SWEEP_MIN_AGE_MS): Promise<string[]> {
  if (!GRAPH_NAME_RE.test(graph)) throw new Error(`bad graph name ${JSON.stringify(graph)}`);
  const graphs = join(projectDataDir(projectDir), "graphs", graph);
  let names: string[];
  try { names = await readdir(graphs); } catch { return []; }
  const cutoff = Date.now() - minAgeMs;
  const removed: string[] = [];
  for (const name of names) {
    if (!name.startsWith("browser-profile-")) continue;
    const path = join(graphs, name);
    const st = await stat(path).catch(() => null);
    if (!st || st.mtimeMs > cutoff) continue;
    try {
      await rm(path, { recursive: true, force: true });
      removed.push(name);
    } catch { /* a live capture or a permission error: leave it */ }
  }
  return removed;
}
