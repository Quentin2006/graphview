import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { Hono, type Context } from "hono";
import { InMemoryModelsStore, type AuthEvent, type AuthPrompt, type CredentialStore, type ModelsStore } from "@earendil-works/pi-ai";
import type { MutableModels, Provider } from "@earendil-works/pi-ai/models";
import {
  BUILTIN_PROVIDER_IDS, ENDPOINT_APIS, MODEL_ROLES,
  type ContainerRuntimeSetting, type ContainerRuntimeStatus, type CustomEndpoint, type EndpointApi, type LoginEvent, type LoginPrompt,
  type LoginState, type LoginType, type ModelOption, type ProviderStatus, type RuntimeStatus, type SettingsView, type TestResult,
} from "../shared/settings.ts";
import { CONTAINER_RUNTIMES, HOST_REVIEWS, PR_BACKENDS, checkRunPatch, checkWorkers, WORKER_DEST_RE } from "../shared/settings.ts";
import type { WorkerProbeResult } from "../shared/worker-protocol.ts";
import { endpointListHeaders, parseEndpointModelList } from "./engine/live-models-others.ts";
import { DOCKER_SETUP, PODMAN_SETUP, detectRuntime, dockerUnavailableReason, type RuntimeDetection } from "./engine/podman.ts";
import { probeWorker as probeWorkerOverSsh } from "./engine/worker.ts";
import { lastRefreshedAt, refreshAllModels } from "./engine/model-refresh.ts";
import { checkBaseUrl, loginOptions } from "./engine/providers.ts";
import { SettingsError, checkApiKey, type SettingsService } from "./engine/settings.ts";
import { readNotifyWebhookUrl, writeNotifyWebhookUrl } from "./engine/credentials.ts";
import { resetSlotHealth } from "./engine/pool.ts";
import type { GlobalScheduler } from "./engine/scheduler.ts";

/** Loopback, private, link-local and unspecified/this-network IPv4 ranges. */
function isPrivateIpv4(a: number, b: number): boolean {
  return a === 0 || a === 10 || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168);
}

/** Expand an IPv6 literal (already normalized by the URL parser, no brackets) to eight 16-bit groups. */
function ipv6Groups(host: string): number[] | null {
  const halves = host.split("%")[0].split("::");
  if (halves.length > 2) return null;
  const side = (s: string) => (s ? s.split(":") : []);
  const expandTail = (groups: string[]): string[] | null => {
    const last = groups[groups.length - 1];
    if (!last?.includes(".")) return groups;
    if (isIP(last) !== 4) return null;
    const [a, b, c, d] = last.split(".").map(Number);
    return [...groups.slice(0, -1), ((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
  };
  const left = expandTail(side(halves[0]));
  const right = expandTail(halves.length === 2 ? side(halves[1]) : []);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (halves.length === 2 ? missing < 1 : missing !== 0) return null;
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right];
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return nums.some(Number.isNaN) ? null : nums;
}

/** Unspecified, loopback, IPv4-mapped/compatible, unique-local (fc00::/7) and link-local (fe80::/10) IPv6. */
function isPrivateIpv6(g: number[]): boolean {
  if (g.every((x) => x === 0)) return true;
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true;
  if (g.slice(0, 5).every((x) => x === 0) && (g[5] === 0 || g[5] === 0xffff)) {
    return isPrivateIpv4(g[6] >> 8, g[6] & 0xff);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  return false;
}

export function isPrivateHost(host: string): boolean {
  if (host === "localhost") return true;
  const family = isIP(host);
  if (family === 4) {
    const [a, b] = host.split(".").map(Number);
    return isPrivateIpv4(a, b);
  }
  if (family === 6) {
    const groups = ipv6Groups(host);
    return groups !== null && isPrivateIpv6(groups);
  }
  return false;
}

export interface SettingsApiDeps {
  models: MutableModels;
  store: CredentialStore;
  settings: SettingsService;
  scheduler?: GlobalScheduler;
  modelsStore?: ModelsStore;
  /** For probe/test requests; tests inject a stub. Default: global fetch. */
  fetch?: typeof fetch;
  /** Login sessions expire after this long. Default 10 minutes. */
  loginTtlMs?: number;
  /** Timeout of POST /endpoints/probe. Default 8000. */
  probeTimeoutMs?: number;
  /** For POST /settings/workers/probe; tests inject a stub. Default: probe over real ssh. */
  probeWorker?: (dest: string) => Promise<WorkerProbeResult>;
}

export type SettingsApi = Hono & { dispose(): void };

/** One runtime's status slice: setup hints only when it is unavailable. */
const runtimeStatus = (d: RuntimeDetection): RuntimeStatus => ({
  available: d.available,
  ...(d.version ? { version: d.version } : {}),
  ...(d.rootless !== undefined ? { rootless: d.rootless } : {}),
  ...(d.available ? {} : d.runtime === "podman"
    ? { commands: PODMAN_SETUP.commands, rootlessHint: PODMAN_SETUP.rootlessHint, ...(d.error ? { error: d.error } : {}) }
    : { commands: DOCKER_SETUP.commands, daemonHint: DOCKER_SETUP.daemonHint, ...(d.error ? { error: d.error } : {}) }),
});

/** Both runtimes' availability plus what the selected setting resolves to ("auto" prefers Podman). */
export async function containerRuntimeStatus(selected: ContainerRuntimeSetting, refresh = false): Promise<ContainerRuntimeStatus> {
  const dockerReason = dockerUnavailableReason();
  const [podmanDetection, dockerDetection] = await Promise.all([
    detectRuntime("podman", undefined, refresh),
    dockerReason
      ? Promise.resolve({ runtime: "docker" as const, available: false, error: dockerReason })
      : detectRuntime("docker", undefined, refresh),
  ]);
  const podman = runtimeStatus(podmanDetection);
  const docker = runtimeStatus(dockerDetection);
  const resolved = selected === "podman" ? (podman.available ? "podman" : null)
    : selected === "docker" ? (docker.available ? "docker" : null)
      : podman.available ? "podman" : docker.available ? "docker" : null;
  return { selected, resolved, podman, docker };
}

/** Deprecated /api/podman/status alias: probe only Podman, so its latency never depends on Docker. */
export async function podmanRuntimeStatus(refresh = false): Promise<RuntimeStatus> {
  return runtimeStatus(await detectRuntime("podman", undefined, refresh));
}

const PROBE_MAX_BYTES = 5_000_000;
const MAX_EVENTS = 200;

/** Read a body up to max bytes, aborting the stream once it is exceeded. Returns null when too large. */
async function readLimited(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (res.body && Number.isFinite(declared) && declared > max) {
    await res.body.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return null;
    }
    text += decoder.decode(value, { stream: true });
  }
}

interface PendingPrompt { prompt: LoginPrompt; resolve(text: string): void; reject(e: Error): void }
interface Session {
  id: string;
  providerId: string;
  type: LoginType;
  status: "running" | "done" | "error";
  events: LoginEvent[];
  pending: Map<string, PendingPrompt>;
  error?: string;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  /** Answers given to prompts: kept only to scrub them out of error messages, never exposed. */
  secrets: Set<string>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function toEvent(e: AuthEvent): LoginEvent {
  switch (e.type) {
    case "info": return { type: "info", message: e.message, ...(e.links ? { links: e.links.map((l) => ({ url: l.url, ...(l.label ? { label: l.label } : {}) })) } : {}) };
    case "auth_url": return { type: "auth_url", url: e.url, ...(e.instructions ? { instructions: e.instructions } : {}) };
    case "device_code":
      return {
        type: "device_code", userCode: e.userCode, verificationUri: e.verificationUri,
        ...(e.intervalSeconds !== undefined ? { intervalSeconds: e.intervalSeconds } : {}),
        ...(e.expiresInSeconds !== undefined ? { expiresInSeconds: e.expiresInSeconds } : {}),
      };
    case "progress": return { type: "progress", message: e.message };
  }
}

function toPrompt(id: string, p: AuthPrompt): LoginPrompt {
  const base: LoginPrompt = { id, type: p.type, message: p.message };
  if (p.type !== "select" && p.placeholder) base.placeholder = p.placeholder;
  if (p.type === "select") base.options = p.options.map((o) => ({ id: o.id, label: o.label, ...(o.description ? { description: o.description } : {}) }));
  return base;
}

/** The settings/providers/login routes, relative to /api. */
export function createSettingsApi(deps: SettingsApiDeps): SettingsApi {
  const { models, store, settings } = deps;
  const doFetch = deps.fetch ?? fetch;
  const ttl = deps.loginTtlMs ?? 10 * 60_000;
  const probeTimeout = deps.probeTimeoutMs ?? 8000;
  const api = new Hono() as SettingsApi;
  const sessions = new Map<string, Session>();
  const modelsStore = deps.modelsStore ?? new InMemoryModelsStore();
  const refreshDeps = { models, store, settings, modelsStore, fetch: doFetch };
  const refreshProvider = (id: string) => {
    void refreshAllModels(refreshDeps, { providers: [id], force: true }).then((result) => {
      for (const provider of result.providers) if (provider.status === "error") console.warn(`[graphview] model refresh failed for ${provider.id}`);
    }).catch(() => console.warn(`[graphview] model refresh failed for ${id}`));
  };

  api.onError((e, c) => {
    if (e instanceof SettingsError) return c.json({ errors: e.errors }, e.status);
    // Name only: messages can carry request fragments.
    console.error(`[graphview] settings api error: ${e instanceof Error ? e.name : "unknown"}`);
    return c.json({ errors: ["internal error"] }, 500);
  });

  const bad = (c: Context, errors: string | string[], status: 400 | 404 | 409 | 502 = 400) =>
    c.json({ errors: Array.isArray(errors) ? errors : [errors] }, status);

  async function body(c: Context): Promise<Record<string, unknown> | null> {
    try {
      const v: unknown = await c.req.json();
      return isRecord(v) ? v : null;
    } catch {
      return null;
    }
  }

  // ---------------------------------------------------------------- views

  const providerList = (): Provider[] => {
    const all = [...models.getProviders()];
    const rank = (p: Provider) => { const i = BUILTIN_PROVIDER_IDS.indexOf(p.id); return i < 0 ? BUILTIN_PROVIDER_IDS.length : i; };
    return all.map((p, i) => ({ p, i })).sort((a, b) => rank(a.p) - rank(b.p) || a.i - b.i).map((x) => x.p);
  };

  async function statusOf(p: Provider): Promise<ProviderStatus> {
    const check = await models.checkAuth(p.id).catch(() => undefined);
    const ep = settings.endpoint(p.id);
    return {
      id: p.id,
      name: p.name,
      configured: !!check,
      ...(check ? { authType: check.type, ...(check.source ? { source: check.source } : {}) } : {}),
      supportsOAuth: !!p.auth.oauth,
      supportsApiKey: !!p.auth.apiKey,
      ...(p.auth.oauth?.isSubscription ? { subscription: true } : {}),
      ...(p.auth.oauth ? { oauthName: p.auth.oauth.name } : {}),
      ...(ep ? { custom: true, ...(ep.keyless ? { keyless: true } : {}) } : {}),
    };
  }

  async function endpointView(id: string): Promise<CustomEndpoint> {
    const ep = settings.endpoint(id)!;
    return { ...ep, hasKey: await settings.hasKey(id) };
  }

  async function settingsView(): Promise<SettingsView> {
    const s = settings.get();
    const customEndpoints: CustomEndpoint[] = [];
    for (const e of s.customEndpoints) customEndpoints.push({ ...e, hasKey: await settings.hasKey(e.id) });
    const isolation = settings.isolation();
    const runtimes = await containerRuntimeStatus(isolation.containerRuntime);
    return {
      modelsRefreshedAt: lastRefreshedAt(),
      architectModel: s.architectModel ?? null,
      defaultNodeModel: s.defaultNodeModel ?? null,
      titleModel: s.titleModel ?? null,
      subagentModel: s.subagentModel ?? null,
      verifyModel: s.verifyModel ?? null,
      ...isolation,
      run: settings.run(),
      workers: settings.workers(),
      podmanAvailable: runtimes.resolved !== null,
      runtimes,
      effective: await settings.effective(),
      ready: (await models.getAvailable().catch(() => [])).length > 0,
      customEndpoints,
    };
  }

  const providerOr404 = (c: Context): Provider | undefined => models.getProvider(c.req.param("id") ?? "");

  // ---------------------------------------------------------------- settings + models

  api.get("/settings", async (c) => c.json(await settingsView()));
  api.get("/scheduler", (c) => c.json({
    enabled: settings.run().globalSchedulerEnabled,
    ...(deps.scheduler?.stats(settings.run().globalParallelCap) ?? { running: 0, globalParallelCap: settings.run().globalParallelCap, graphs: 0 }),
  }));

  api.put("/settings", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object");
    const patch: Partial<Record<(typeof MODEL_ROLES)[number], string | null>> & {
      prBackend?: string; hostReview?: string; containerRuntime?: string; workers?: unknown; run?: Record<string, unknown>;
    } = {};
    const errors: string[] = [];
    for (const role of MODEL_ROLES) {
      const v = b[role];
      if (v === undefined) continue;
      if (v !== null && typeof v !== "string") errors.push(`${role} must be a "provider/modelId" string or null`);
      else patch[role] = v;
    }
    if (b.prBackend !== undefined) {
      if (typeof b.prBackend !== "string" || !(PR_BACKENDS as readonly string[]).includes(b.prBackend))
        errors.push("prBackend must be auto, github or local");
      else patch.prBackend = b.prBackend as import("../shared/settings.ts").PrBackend;
    }
    if (b.hostReview !== undefined) {
      if (typeof b.hostReview !== "string" || !(HOST_REVIEWS as readonly string[]).includes(b.hostReview))
        errors.push("hostReview must be ask or auto");
      else patch.hostReview = b.hostReview as import("../shared/settings.ts").HostReview;
    }
    if (b.containerRuntime !== undefined) {
      if (typeof b.containerRuntime !== "string" || !(CONTAINER_RUNTIMES as readonly string[]).includes(b.containerRuntime))
        errors.push("containerRuntime must be auto, podman or docker");
      else patch.containerRuntime = b.containerRuntime as ContainerRuntimeSetting;
    }
    if (b.run !== undefined) {
      const checked = checkRunPatch(b.run);
      if (!checked.ok) errors.push(...checked.errors);
      else patch.run = b.run as Record<string, unknown>;
    }
    if (b.workers !== undefined) {
      const checked = checkWorkers(b.workers);
      if (!checked.ok) errors.push(...checked.errors);
      else patch.workers = checked.value;
    }
    if (errors.length) return bad(c, errors);
    await settings.update(patch as any);
    return c.json(await settingsView());
  });

  // The server-side notify webhook: the URL is a credential-store secret (like a provider
  // key), presence = enabled. Only {webhookConfigured} ever comes back, never the URL.
  // SSRF note: the URL is user-entered on their own server by design (ntfy.sh-style target).
  api.get("/settings/webhook", async (c) => c.json({ webhookConfigured: !!(await readNotifyWebhookUrl(store)) }));

  api.put("/settings/webhook", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object like {\"webhookUrl\": \"https://...\"}");
    if (b.webhookUrl === null) {
      await writeNotifyWebhookUrl(store, null);
      return c.json({ webhookConfigured: false });
    }
    if (typeof b.webhookUrl !== "string") return bad(c, "webhookUrl must be a string or null");
    const url = b.webhookUrl.trim();
    if (!url) return bad(c, "webhookUrl must not be empty");
    if (url.length > 512) return bad(c, "webhookUrl is too long (max 512 characters)");
    let parsed: URL;
    try { parsed = new URL(url); } catch { return bad(c, "webhookUrl must be a valid http(s) URL"); }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return bad(c, "webhookUrl must be a valid http(s) URL");
    // Reject private/loopback/link-local URL literals (IPv4 in any parsed form, and IPv6 ULA,
    // link-local, unspecified, loopback and IPv4-mapped/compatible addresses).
    // Literal checks only (v1): a public hostname that resolves to a private address at fetch time
    // (DNS rebinding) is a documented residual — the URL is owner-entered on their own server by design.
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (isPrivateHost(host)) return bad(c, "webhookUrl must not point to a private, loopback or link-local address");
    await writeNotifyWebhookUrl(store, url);
    return c.json({ webhookConfigured: true });
  });

  // Probe a worker over ssh (the settings card's Test button). dest is the only input.
  api.post("/settings/workers/probe", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object");
    if (typeof b.dest !== "string" || !WORKER_DEST_RE.test(b.dest)) return bad(c, "dest must look like [user@]host");
    const result = await (deps.probeWorker ?? ((dest: string) => probeWorkerOverSsh({ dest })))(b.dest);
    return c.json(result, result.ok ? 200 : 502);
  });

  // The global run settings (limits that shape a run). PUT takes a partial object; null resets a key to its default.
  api.get("/settings/run", (c) => c.json(settings.run()));

  api.put("/settings/run", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object");
    const checked = checkRunPatch(b);
    if (!checked.ok) return bad(c, checked.errors);
    await settings.update({ run: b as never });
    return c.json(settings.run());
  });

  api.post("/models/refresh", async (c) => {
    const text = await c.req.text();
    let input: unknown = {};
    if (text.trim()) {
      try { input = JSON.parse(text); } catch { return bad(c, "body must be a JSON object"); }
    }
    if (!isRecord(input)) return bad(c, "body must be a JSON object");
    if (input.providers !== undefined && (!Array.isArray(input.providers) || input.providers.some((id) => typeof id !== "string"))) {
      return bad(c, "providers must be an array of strings");
    }
    return c.json(await refreshAllModels(refreshDeps, { providers: input.providers as string[] | undefined, force: true, signal: c.req.raw.signal }));
  });

  api.get("/models", async (c) => {
    const available = await models.getAvailable().catch(() => []);
    const order = new Map(providerList().map((p, i) => [p.id, i]));
    const names = new Map(providerList().map((p) => [p.id, p.name]));
    const out: ModelOption[] = available.map((m) => ({
      ref: `${m.provider}/${m.id}`,
      provider: m.provider,
      providerName: names.get(m.provider) ?? m.provider,
      id: m.id,
      name: m.name || m.id,
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m.reasoning ? { reasoning: true } : {}),
      images: m.input.includes("image"),
      ...(settings.endpoint(m.provider) ? { custom: true } : {}),
    }));
    out.sort((a, b) => (order.get(a.provider) ?? 99) - (order.get(b.provider) ?? 99));
    return c.json(out);
  });

  // ---------------------------------------------------------------- providers

  api.get("/providers", async (c) => c.json(await Promise.all(providerList().map(statusOf))));

  // Candidate-key check before storing: the same models-list URL/headers the refresh paths use
  // (live-models-others.ts for anthropic/openai/endpoints, live-models.ts for OpenCode). Validation
  // runs before persisting, so an auth rejection leaves any previous credential exactly as it was.
  // 401/403 is the definitive-rejection pattern (cf. isAuthModelFailure in engine/run.ts); anything
  // else (network throw, timeout, 5xx, …) is "unreachable" — the key is saved unverified.
  const checkCandidateKey = async (p: Provider, key: string): Promise<"ok" | "auth" | "unreachable" | "skip"> => {
    let url: string;
    let headers: Record<string, string>;
    const ep = settings.endpoint(p.id);
    if (ep) {
      if (ep.keyless) return "skip"; // fixture/local keyless endpoints: never gate the save on a probe
      url = `${ep.baseUrl}/models`;
      headers = endpointListHeaders(ep.api, key);
    } else if (p.id === "anthropic") {
      url = "https://api.anthropic.com/v1/models?limit=1000";
      headers = { "x-api-key": key, "anthropic-version": "2023-06-01" };
    } else if (p.id === "openai") {
      url = "https://api.openai.com/v1/models";
      headers = { authorization: `Bearer ${key}` };
    } else if (p.id === "opencode-go") {
      url = "https://opencode.ai/zen/go/v1/models";
      headers = { authorization: `Bearer ${key}` };
    } else if (p.id === "opencode") {
      url = "https://opencode.ai/zen/v1/models";
      headers = { authorization: `Bearer ${key}` };
    } else return "skip";
    try {
      const res = await doFetch(url, { headers, signal: AbortSignal.timeout(probeTimeout), redirect: "manual" });
      if (res.ok) return "ok";
      return res.status === 401 || res.status === 403 ? "auth" : "unreachable";
    } catch {
      return "unreachable"; // never logged: error text can carry request fragments
    }
  };

  api.put("/providers/:id/key", async (c) => {
    const p = providerOr404(c);
    if (!p) return bad(c, "no such provider", 404);
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object like {\"key\": \"...\"}");
    if (!p.auth.apiKey) return bad(c, `${p.name} has no API-key sign-in; use the login route`);
    const key = checkApiKey(b.key);
    const verdict = await checkCandidateKey(p, key);
    if (verdict === "auth") return bad(c, `That API key was rejected (${p.name}) — check it and try again`);
    await store.modify(p.id, async () => ({ type: "api_key", key }));
    // The old key's failures must not keep the account excluded after a replacement.
    resetSlotHealth(models, p.id);
    const status = await statusOf(p);
    refreshProvider(p.id);
    return c.json(verdict === "unreachable"
      ? { ...status, warning: "Saved, but couldn't verify the key (provider unreachable)" }
      : status);
  });

  api.delete("/providers/:id/credential", async (c) => {
    const p = providerOr404(c);
    if (!p) return bad(c, "no such provider", 404);
    await models.logout(p.id);
    return c.json(await statusOf(p));
  });

  // ---------------------------------------------------------------- login sessions

  function finish(s: Session, status: "done" | "error", error?: string) {
    s.status = status;
    if (error !== undefined) s.error = error;
    for (const pend of s.pending.values()) pend.reject(new Error("login finished"));
    s.pending.clear();
    if (status === "done") refreshProvider(s.providerId);
  }

  function drop(s: Session) {
    clearTimeout(s.timer);
    s.abort.abort();
    for (const pend of s.pending.values()) pend.reject(new Error("login cancelled"));
    s.pending.clear();
    sessions.delete(s.id);
  }

  const scrub = (s: Session, message: string): string => {
    let out = message;
    for (const secret of s.secrets) if (secret.length >= 6) out = out.split(secret).join("[hidden]");
    return out.length > 500 ? `${out.slice(0, 500)}…` : out;
  };

  function startLogin(p: Provider, type: LoginType): Session {
    for (const old of [...sessions.values()]) if (old.providerId === p.id) drop(old);
    const abort = new AbortController();
    const s: Session = {
      id: randomUUID(), providerId: p.id, type, status: "running", events: [], pending: new Map(), abort, secrets: new Set(),
      timer: setTimeout(() => drop(s), ttl),
    };
    s.timer.unref?.();
    sessions.set(s.id, s);
    const interaction = {
      signal: abort.signal,
      notify: (e: AuthEvent) => {
        if (s.events.length < MAX_EVENTS) s.events.push(toEvent(e));
      },
      prompt: (prompt: AuthPrompt) => new Promise<string>((resolve, reject) => {
        if (abort.signal.aborted || s.status !== "running") return reject(new Error("login cancelled"));
        const id = randomUUID();
        s.pending.set(id, { prompt: toPrompt(id, prompt), resolve, reject });
        prompt.signal?.addEventListener("abort", () => {
          if (s.pending.delete(id)) reject(new Error("prompt cancelled"));
        }, { once: true });
      }),
    };
    models.login(p.id, type, interaction, loginOptions()).then(
      () => finish(s, "done"),
      (e: unknown) => finish(s, "error", scrub(s, e instanceof Error ? e.message : "login failed")),
    );
    return s;
  }

  api.post("/providers/:id/login", async (c) => {
    const p = providerOr404(c);
    if (!p) return bad(c, "no such provider", 404);
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object like {\"type\": \"oauth\"}");
    if (b.type !== "oauth" && b.type !== "api_key") return bad(c, 'type must be "oauth" or "api_key"');
    if (b.type === "oauth" && !p.auth.oauth) return bad(c, `${p.name} does not support OAuth sign-in`);
    if (b.type === "api_key" && !p.auth.apiKey?.login) return bad(c, `${p.name} does not support API-key sign-in`);
    return c.json({ sessionId: startLogin(p, b.type).id }, 201);
  });

  const sessionOr404 = (c: Context): Session | undefined => sessions.get(c.req.param("sid") ?? "");

  api.get("/logins/:sid", (c) => {
    const s = sessionOr404(c);
    if (!s) return bad(c, "no such login session (it may have expired)", 404);
    const first = s.pending.values().next().value as PendingPrompt | undefined;
    const state: LoginState = {
      sessionId: s.id, providerId: s.providerId, type: s.type, status: s.status, events: [...s.events],
      prompt: first ? first.prompt : null, ...(s.error !== undefined ? { error: s.error } : {}),
    };
    return c.json(state);
  });

  api.post("/logins/:sid/answer", async (c) => {
    const s = sessionOr404(c);
    if (!s) return bad(c, "no such login session (it may have expired)", 404);
    const b = await body(c);
    if (!b || typeof b.promptId !== "string" || typeof b.text !== "string") return bad(c, "promptId and text (strings) are required");
    const pend = s.pending.get(b.promptId);
    if (!pend) return bad(c, "that prompt is not waiting for an answer", 409);
    if (b.text.length > 20_000) return bad(c, "answer is too long");
    if (pend.prompt.type === "select" && !pend.prompt.options?.some((o) => o.id === b.text)) return bad(c, "text must be one of the option ids");
    if (pend.prompt.type !== "text" && b.text.trim() === "") return bad(c, "answer must not be empty");
    s.pending.delete(b.promptId);
    s.secrets.add(b.text);
    pend.resolve(b.text);
    return c.json({ ok: true });
  });

  api.delete("/logins/:sid", (c) => {
    const s = sessionOr404(c);
    if (!s) return bad(c, "no such login session (it may have expired)", 404);
    drop(s);
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- custom endpoints

  api.post("/endpoints", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object");
    const ep = await settings.addEndpoint(b as never);
    return c.json(await endpointView(ep.id), 201);
  });

  // Registered before /endpoints/:id so "probe" is never read as an id.
  api.post("/endpoints/probe", async (c) => {
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object");
    // With endpointId, only that custom endpoint's stored key may be reused, and only against its
    // stored baseUrl/api — never an arbitrary credential-store key sent to a caller-supplied URL.
    let baseUrl: string;
    let api2: EndpointApi = "openai-completions";
    let storedKey: string | undefined;
    if (b.endpointId !== undefined) {
      if (typeof b.endpointId !== "string") return bad(c, "endpointId must be a string");
      const ep = settings.endpoint(b.endpointId);
      if (!ep) return bad(c, `no such endpoint "${b.endpointId}"`, 404);
      baseUrl = ep.baseUrl;
      api2 = ep.api;
      if (b.baseUrl !== undefined) {
        const url = checkBaseUrl(b.baseUrl);
        if (!url.ok) return bad(c, url.errors);
        if (url.value !== ep.baseUrl)
          return bad(c, "baseUrl does not match the endpoint named by endpointId; save the endpoint first or probe without endpointId");
      }
      if (b.api !== undefined && b.api !== ep.api)
        return bad(c, "api does not match the endpoint named by endpointId; save the endpoint first or probe without endpointId");
      const cred = await store.read(ep.id).catch(() => undefined);
      if (cred?.type === "api_key" && cred.key) storedKey = cred.key;
    } else {
      const url = checkBaseUrl(b.baseUrl);
      if (!url.ok) return bad(c, url.errors);
      baseUrl = url.value;
      if (b.api !== undefined) {
        if (typeof b.api !== "string" || !(ENDPOINT_APIS as readonly string[]).includes(b.api)) return bad(c, `api must be one of ${ENDPOINT_APIS.join(", ")}`);
        api2 = b.api as EndpointApi;
      }
    }
    let key: string | undefined;
    if (b.apiKey !== undefined && b.apiKey !== null && b.apiKey !== "") key = checkApiKey(b.apiKey);
    else key = storedKey;
    const headers = endpointListHeaders(api2, key);
    let res: Response;
    try {
      res = await doFetch(`${baseUrl}/models`, { headers, signal: AbortSignal.timeout(probeTimeout), redirect: "manual" });
    } catch (e) {
      const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
      return bad(c, timedOut ? `no answer from ${baseUrl} within ${Math.round(probeTimeout / 1000)}s` : `cannot reach ${baseUrl}`, 502);
    }
    if (!res.ok) return bad(c, `${baseUrl}/models answered ${res.status}${res.status === 401 || res.status === 403 ? " (check the API key)" : ""}`, 502);
    // Bound the read itself: a caller-supplied URL must not stream an unbounded body into memory.
    const declared = Number(res.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > PROBE_MAX_BYTES) {
      await res.body?.cancel().catch(() => {});
      return bad(c, "the model list is too large", 502);
    }
    let text: string | null;
    try { text = await readLimited(res, PROBE_MAX_BYTES); } catch { return bad(c, "the server closed the connection", 502); }
    if (text === null) return bad(c, "the model list is too large", 502);
    let json: unknown;
    try { json = JSON.parse(text); } catch { return bad(c, `${baseUrl}/models did not return JSON`, 502); }
    const result = parseEndpointModelList(json);
    if (!result) return bad(c, `${baseUrl}/models did not return a model list`, 502);
    return c.json(result);
  });

  api.put("/endpoints/:id", async (c) => {
    const id = c.req.param("id");
    if (!settings.endpoint(id)) return bad(c, `no such endpoint "${id}"`, 404);
    const b = await body(c);
    if (!b) return bad(c, "body must be a JSON object");
    await settings.updateEndpoint(id, b as never);
    return c.json(await endpointView(id));
  });

  api.delete("/endpoints/:id", async (c) => {
    await settings.removeEndpoint(c.req.param("id"));
    return c.json({ ok: true });
  });

  api.post("/endpoints/:id/test", async (c) => {
    const id = c.req.param("id");
    const ep = settings.endpoint(id);
    if (!ep) return bad(c, `no such endpoint "${id}"`, 404);
    const b = (await body(c)) ?? {};
    const wanted = typeof b.model === "string" ? b.model : ep.models[0]?.id;
    const model = wanted ? models.getModel(id, wanted) : undefined;
    if (!model) return bad(c, `the endpoint has no model "${wanted ?? ""}"`);
    const cred = await store.read(id).catch(() => undefined);
    const redact = (s: string) => {
      const k = cred?.type === "api_key" ? cred.key : undefined;
      const out = k && k.length >= 6 ? s.split(k).join("[hidden]") : s;
      return out.length > 400 ? `${out.slice(0, 400)}…` : out;
    };
    const done = (r: TestResult) => c.json(r);
    try {
      const reply = await models.completeSimple(
        model,
        { messages: [{ role: "user", content: "say ok", timestamp: Date.now() }] },
        { maxTokens: Math.min(model.maxTokens, 256), signal: AbortSignal.timeout(30_000), sessionId: randomUUID() },
      );
      if (reply.stopReason === "error" || reply.stopReason === "aborted") {
        return done({ ok: false, message: redact(reply.errorMessage || `the request ended with "${reply.stopReason}"`) });
      }
      const text = reply.content.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
      return done({ ok: true, message: text ? `${ep.name} answered: ${redact(text.slice(0, 100))}` : `${ep.name} answered (no text)` });
    } catch (e) {
      return done({ ok: false, message: redact(e instanceof Error ? e.message : "request failed") });
    }
  });

  api.dispose = () => { for (const s of [...sessions.values()]) drop(s); };
  return api;
}
