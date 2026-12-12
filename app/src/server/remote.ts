// Opt-in tailnet access. Off by default: the server then behaves exactly as a local-only app.
// With GRAPHVIEW_TAILSCALE=1 the server still binds 127.0.0.1 only; `tailscale serve` terminates HTTPS on the
// tailnet and reverse-proxies to it. Tailnet membership is not enough (devices can be shared in from other users),
// so every remote request must also carry a Tailscale identity header whose login is in the allowed list.
import { execFile } from "node:child_process";
import { networkInterfaces } from "node:os";
import type { AccessInfo, AccessUrl } from "../shared/settings.ts";

export interface RemoteConfig {
  enabled: boolean;
  /** Remote host names accepted through the proxy (lower-case, no trailing dot). */
  hosts: string[];
  /** Tailscale login names (e.g. "me@example.com") allowed to use the remote host. Lower-case. */
  users: string[];
  /** Why the config is unusable (no users), logged at startup. */
  problem?: string;
}

export interface TailscaleSelf {
  host?: string;
  userLogin?: string;
}

/** Parses `tailscale status --json`: the Self DNS name and the LoginName of the Self user. */
export function parseTailscaleStatus(json: unknown): TailscaleSelf {
  const status = (json ?? {}) as { Self?: { DNSName?: unknown; UserID?: unknown }; User?: Record<string, { LoginName?: unknown }> };
  const self = status.Self ?? {};
  const out: TailscaleSelf = {};
  if (typeof self.DNSName === "string" && self.DNSName.replace(/\.$/, "") !== "") out.host = self.DNSName.replace(/\.$/, "").toLowerCase();
  const uid = self.UserID;
  if (uid !== undefined && status.User) {
    const user = status.User[String(uid)];
    if (user && typeof user.LoginName === "string" && user.LoginName !== "") out.userLogin = user.LoginName.toLowerCase();
  }
  return out;
}

export type TailscaleDetector = () => Promise<TailscaleSelf>;

/** Runs `tailscale status --json` with a timeout. Errors reject; callers decide how to log. */
export function execTailscaleStatus(timeoutMs = 5_000): Promise<TailscaleSelf> {
  return new Promise((resolveP, reject) => {
    execFile("tailscale", ["status", "--json"], { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) return reject(new Error(`tailscale status failed: ${err.message}`));
      try { resolveP(parseTailscaleStatus(JSON.parse(stdout))); } catch (e) {
        reject(new Error(`tailscale status output is not JSON: ${(e as Error).message}`));
      }
    });
  });
}

const splitList = (raw: string | undefined) =>
  (raw ?? "").split(",").map((s) => s.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);

/** Loopback names with brackets/IPv4-mapped forms normalised away: `::1`, `[::1]`, `::ffff:127.0.0.1`, … */
const LOOPBACK_NAMES = new Set(["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:7f00:0001"]);
const bareHostName = (v: string) => v.trim().toLowerCase().replace(/\.$/, "").replace(/^\[/, "").replace(/\]$/, "");
const isLoopbackName = (v: string): boolean => LOOPBACK_NAMES.has(bareHostName(v));

/**
 * Builds the remote-access config from the environment. `detect` is injectable so tests never run the real binary.
 * Logs through `log` (defaults to console.warn) when detection fails or no users are allowed.
 */
export async function loadRemoteConfig(
  env: NodeJS.ProcessEnv = process.env,
  detect: TailscaleDetector = () => execTailscaleStatus(),
  log: (m: string) => void = (m) => console.warn(`[graphview] ${m}`),
): Promise<RemoteConfig> {
  const enabled = env.GRAPHVIEW_TAILSCALE === "1";
  const envHosts = splitList(env.GRAPHVIEW_ALLOWED_HOSTS);
  const envUsers = splitList(env.GRAPHVIEW_ALLOWED_USERS);
  if (!enabled) return { enabled: false, hosts: [], users: [] };

  let detected: TailscaleSelf = {};
  try {
    detected = await detect();
  } catch (e) {
    log(`tailnet access: could not read tailscale status (${(e as Error).message}); set GRAPHVIEW_ALLOWED_HOSTS and GRAPHVIEW_ALLOWED_USERS to configure it by hand`);
  }
  const hosts = [...new Set([...(detected.host ? [detected.host] : []), ...envHosts])];
  const users = [...new Set([...(detected.userLogin ? [detected.userLogin] : []), ...envUsers])];
  const config: RemoteConfig = { enabled: true, hosts, users };
  if (users.length === 0) {
    config.problem = "no allowed users (tailscale detection gave none and GRAPHVIEW_ALLOWED_USERS is empty): all remote requests are refused";
    log(`tailnet access: ${config.problem}`);
  }
  if (hosts.length === 0) log("tailnet access: no remote host detected; remote requests will be refused as unknown hosts");
  return config;
}

/** Hostname of a Host header value without the port; bracketed/bare IPv6 literals stay whole. */
export const hostName = (value: string | undefined): string => {
  const v = (value ?? "").trim().toLowerCase();
  if (v.startsWith("[")) { const end = v.indexOf("]"); return end >= 0 ? v.slice(0, end + 1) : v; }
  return v.split(":").length > 2 ? v : v.replace(/:\d+$/, "");
};

export type HostDecision =
  | { kind: "local" }
  | { kind: "remote"; allowed: true }
  | { kind: "refuse"; status: 403; reason: string };

/**
 * Decides what to do with a request's Host. Local hosts are unchanged from the local-only behaviour.
 * An allowed remote host needs the Tailscale-User-Login header to be an allowed user.
 */
export function decideHost(config: RemoteConfig, host: string | undefined, userLogin: string | undefined, forwardedHost?: string): HostDecision {
  const name = hostName(host);
  const login = (userLogin ?? "").trim().toLowerCase();
  // A proxy that rewrote Host to a local name but forwards an allowed remote host is still a remote request.
  const forwarded = (forwardedHost ?? "").split(",")[0]!.trim().toLowerCase().replace(/:\d+$/, "");
  const proxiedRemote = forwarded !== "" && config.enabled && config.hosts.includes(forwarded) && isLoopbackName(name);
  // `tailscale serve` forwards the client-supplied Host unchanged, so a local-looking Host proves nothing
  // once the proxy has added its identity header: any request carrying one is remote and must pass the
  // allowlist below. A missing Host counts as local only with remote access off and no identity, so
  // in-process callers that send no Host (Hono `app.request()` in tests) keep working.
  if (!proxiedRemote && login === "" && (isLoopbackName(name) || (name === "" && !config.enabled))) return { kind: "local" };
  const target = proxiedRemote ? forwarded : name;
  if (!config.enabled || !config.hosts.includes(target)) return { kind: "refuse", status: 403, reason: "forbidden host" };
  if (config.users.length === 0) return { kind: "refuse", status: 403, reason: "remote access: no allowed users configured" };
  if (login === "") return { kind: "refuse", status: 403, reason: "remote access: missing Tailscale identity" };
  if (!config.users.includes(login)) return { kind: "refuse", status: 403, reason: "remote access: user not allowed" };
  return { kind: "remote", allowed: true };
}

/**
 * Same-origin check for non-GET requests. Local requests keep the exact old rule (Origin host equals Host).
 * For an allowed remote host, a proxy may rewrite Host to 127.0.0.1, so X-Forwarded-Host is accepted too,
 * but only when the request is for an allowed remote host.
 */
export function originAllowed(config: RemoteConfig, origin: string, host: string | undefined, forwardedHost: string | undefined, userLogin: string | undefined): boolean {
  let originHost: string;
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return false; }
  if (originHost === (host ?? "").toLowerCase()) return true;
  const decision = decideHost(config, host, userLogin, forwardedHost);
  if (decision.kind !== "remote") return false;
  const fwd = (forwardedHost ?? "").split(",")[0]!.trim().toLowerCase();
  return fwd !== "" && originHost === fwd;
}

/** The URL to open on the phone, when remote access is on and a host is known. */
export function phoneUrl(config: RemoteConfig): string | undefined {
  return config.enabled && config.hosts[0] ? `https://${config.hosts[0]}/` : undefined;
}

export interface InterfaceAddress { address: string; family: string; internal: boolean }

const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "*", ""]);
const loopbackHost = (host: string): boolean => isLoopbackName(host);
const urlFor = (host: string, port: number): string => {
  const h = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${h}:${port}/`;
};

/**
 * The URLs the server is genuinely reachable on, for the phone-access panel: its actual bind
 * address (`bindHost`, as passed to the HTTP server) plus the tailnet phone URL under
 * `tailscale serve`. A loopback bind never invents LAN addresses; a wildcard bind enumerates
 * the non-internal interface addresses. `interfaces` is injectable for tests.
 */
export function accessUrls(
  bindHost: string,
  port: number,
  remote: RemoteConfig,
  interfaces: Record<string, InterfaceAddress[] | undefined> = networkInterfaces(),
): AccessInfo {
  const host = bindHost.trim().toLowerCase();
  const urls: AccessUrl[] = [];
  const push = (url: string, kind: AccessUrl["kind"], loopback: boolean) => {
    if (!urls.some((u) => u.url === url)) urls.push({ url, kind, loopback });
  };
  if (WILDCARD_HOSTS.has(bareHostName(host))) {
    push(urlFor("127.0.0.1", port), "local", true);
    // `::` may be v6-only: advertise the IPv6 loopback too (urlFor brackets it).
    if (bareHostName(host) === "::") push(urlFor("::1", port), "local", true);
    for (const list of Object.values(interfaces)) {
      for (const iface of list ?? []) {
        if (iface.internal) continue;
        const addr = iface.address.toLowerCase();
        if (addr.startsWith("fe80:") || addr.startsWith("fe80.")) continue; // link-local: not routable to a phone
        push(urlFor(iface.address, port), "network", isLoopbackName(addr));
      }
    }
  } else if (loopbackHost(host)) {
    // Advertise the actual bind family: a `::1`/mapped socket need not listen on 127.0.0.1.
    const bare = bareHostName(host);
    push(urlFor(bare === "localhost" ? "127.0.0.1" : bare, port), "local", true);
  } else {
    push(urlFor(host, port), "network", false);
  }
  const phone = phoneUrl(remote);
  if (phone) push(phone, "phone", false);

  const authEnabled = remote.enabled && remote.users.length > 0;
  const nonLoopback = urls.filter((u) => !u.loopback);
  let warning: string | null = null;
  if (nonLoopback.some((u) => u.kind === "network")) {
    warning = "This address is reachable from other devices and Graphview has no sign-in for direct connections: anyone who can reach it can use the app. Only expose it on a trusted network.";
  } else if (nonLoopback.length > 0 && !authEnabled) {
    warning = "Phone access is on but no Tailscale users are allowed, so phone requests are refused. Set GRAPHVIEW_ALLOWED_USERS (or fix Tailscale detection) to let your phone in.";
  }
  return { urls, authEnabled, warning };
}
