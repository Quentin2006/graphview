import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { accessUrls, decideHost, loadRemoteConfig, originAllowed, parseTailscaleStatus, phoneUrl, type RemoteConfig } from "./remote.ts";

const HOST = "myhost.tailnet.ts.net";
const ME = "me@example.com";
const OTHER = "other-user@example.com";
const remoteOn: RemoteConfig = { enabled: true, hosts: [HOST], users: [ME] };

let app: ReturnType<typeof createApp>;
let dir: string;
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-test-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "graphview-test-"));
  cpSync(new URL("../../fixtures/recipe-app", import.meta.url), dir, { recursive: true });
});
afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

const appWith = (remote?: RemoteConfig) => createApp({ projectDir: dir, ...(remote ? { remote } : {}) });
const proxied = (headers: Record<string, string> = {}) => ({ headers: { host: HOST, ...headers } });

describe("remote access: defaults", () => {
  it("is off by default and rejects the tailnet host", async () => {
    app = appWith();
    const res = await app.request("/api/graphs", proxied({ "tailscale-user-login": ME }));
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("forbidden host");
  });

  it("keeps local requests working", async () => {
    app = appWith(remoteOn);
    expect((await app.request("/api/graphs", { headers: { host: "127.0.0.1:4317" } })).status).toBe(200);
    expect((await app.request("/api/graphs", { headers: { host: "localhost" } })).status).toBe(200);
  });
});

describe("remote access: identity check", () => {
  it("accepts an allowed host with an allowed user", async () => {
    app = appWith(remoteOn);
    const res = await app.request("/api/graphs", proxied({ "tailscale-user-login": ME }));
    expect(res.status).toBe(200);
  });

  it("matches the user login case-insensitively", async () => {
    app = appWith(remoteOn);
    expect((await app.request("/api/graphs", proxied({ "tailscale-user-login": "ME@Example.com" }))).status).toBe(200);
  });

  it("refuses an allowed host for a shared-in user", async () => {
    app = appWith(remoteOn);
    const res = await app.request("/api/graphs", proxied({ "tailscale-user-login": OTHER }));
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("remote access: user not allowed");
  });

  it("refuses an allowed host with no identity header", async () => {
    app = appWith(remoteOn);
    const res = await app.request("/api/graphs", proxied());
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("remote access: missing Tailscale identity");
  });

  it("identity-checks a proxied request whose Host was rewritten to 127.0.0.1", async () => {
    app = appWith(remoteOn);
    const denied = await app.request("/api/graphs", { headers: { host: "127.0.0.1", "x-forwarded-host": HOST, "tailscale-user-login": OTHER } });
    expect(denied.status).toBe(403);
    const noId = await app.request("/api/graphs", { headers: { host: "127.0.0.1", "x-forwarded-host": HOST } });
    expect(noId.status).toBe(403);
    const ok = await app.request("/api/graphs", { headers: { host: "127.0.0.1", "x-forwarded-host": HOST, "tailscale-user-login": ME } });
    expect(ok.status).toBe(200);
  });

  it("refuses a spoofed local Host carrying a non-allowed Tailscale identity", async () => {
    app = appWith(remoteOn);
    // `tailscale serve` forwards the client-supplied Host unchanged, so Host: 127.0.0.1 must not skip the allowlist.
    const spoofed = await app.request("/api/graphs", { headers: { host: "127.0.0.1:4317", "x-forwarded-host": "127.0.0.1:4317", "tailscale-user-login": OTHER } });
    expect(spoofed.status).toBe(403);
    const localhost = await app.request("/api/graphs", { headers: { host: "localhost", "tailscale-user-login": OTHER } });
    expect(localhost.status).toBe(403);
  });

  it("does not treat a missing Host as local", () => {
    expect(decideHost(remoteOn, undefined, OTHER)).toMatchObject({ kind: "refuse", status: 403 });
    expect(decideHost(remoteOn, "", undefined)).toMatchObject({ kind: "refuse", status: 403 });
    // With remote access off, no identity and no Host stays local (in-process test helpers send no Host).
    expect(decideHost({ enabled: false, hosts: [], users: [] }, undefined, undefined)).toEqual({ kind: "local" });
    // And a present identity never falls back to local, whatever the Host.
    expect(decideHost(remoteOn, "127.0.0.1", OTHER)).toMatchObject({ kind: "refuse", status: 403 });
    expect(decideHost(remoteOn, "localhost", OTHER, "localhost")).toMatchObject({ kind: "refuse", status: 403 });
  });

  it("refuses unknown hosts", async () => {
    app = appWith(remoteOn);
    const res = await app.request("/api/graphs", { headers: { host: "evil.example", "tailscale-user-login": ME } });
    expect(res.status).toBe(403);
    expect(await res.text()).toBe("forbidden host");
  });

  it("refuses every remote request when the allowed-user list is empty", () => {
    const empty: RemoteConfig = { enabled: true, hosts: [HOST], users: [] };
    expect(decideHost(empty, HOST, ME)).toEqual({ kind: "refuse", status: 403, reason: "remote access: no allowed users configured" });
  });
});

describe("remote access: same-origin for POST through the proxy", () => {
  const post = (headers: Record<string, string>) => app.request("/api/graphs/add-dark-mode/nodes/x/messages", {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ text: "hi" }),
  });

  it("accepts a same-origin POST for the tailnet host", async () => {
    app = appWith(remoteOn);
    const res = await post({ host: HOST, origin: `https://${HOST}`, "tailscale-user-login": ME });
    expect(res.status).not.toBe(403);
  });

  it("accepts a same-origin POST when the proxy rewrites Host to 127.0.0.1", async () => {
    app = appWith(remoteOn);
    const res = await post({ host: "127.0.0.1", origin: `https://${HOST}`, "x-forwarded-host": HOST, "tailscale-user-login": ME });
    expect(res.status).not.toBe(403);
  });

  it("refuses a POST from a foreign origin", async () => {
    app = appWith(remoteOn);
    const res = await post({ host: HOST, origin: "https://evil.example", "tailscale-user-login": ME });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ errors: ["cross-origin request refused"] });
  });

  it("does not trust X-Forwarded-Host for local requests", () => {
    expect(originAllowed(remoteOn, `https://${HOST}`, "127.0.0.1:4317", HOST, undefined)).toBe(false);
  });
});

describe("remote access: detection", () => {
  const sample = {
    Self: { DNSName: "myhost.tailnet.ts.net.", UserID: 1001 },
    User: {
      "1001": { ID: 1001, LoginName: "Me@Example.com" },
      "2002": { ID: 2002, LoginName: OTHER },
    },
  };

  it("parses the Self DNS name and the Self user's login", () => {
    expect(parseTailscaleStatus(sample)).toEqual({ host: HOST, userLogin: ME });
  });

  it("returns nothing for an unusable payload", () => {
    expect(parseTailscaleStatus({})).toEqual({});
  });

  it("builds the config from detection, the env overriding and extending it", async () => {
    const logs: string[] = [];
    const cfg = await loadRemoteConfig(
      { GRAPHVIEW_TAILSCALE: "1", GRAPHVIEW_ALLOWED_USERS: `${OTHER}, ${ME}` },
      async () => parseTailscaleStatus(sample),
      (m) => logs.push(m),
    );
    expect(cfg.enabled).toBe(true);
    expect(cfg.hosts).toEqual([HOST]);
    expect(cfg.users).toEqual([ME, OTHER]);
    expect(phoneUrl(cfg)).toBe(`https://${HOST}/`);
    expect(logs).toEqual([]);
  });

  it("stays off without the env var and never calls detection", async () => {
    let called = false;
    const cfg = await loadRemoteConfig({}, async () => { called = true; return {}; }, () => {});
    expect(cfg.enabled).toBe(false);
    expect(called).toBe(false);
  });

  it("logs and refuses when detection fails and no users are configured", async () => {
    const logs: string[] = [];
    const cfg = await loadRemoteConfig(
      { GRAPHVIEW_TAILSCALE: "1" },
      async () => { throw new Error("boom"); },
      (m) => logs.push(m),
    );
    expect(cfg.users).toEqual([]);
    expect(cfg.problem).toBeDefined();
    expect(logs.some((m) => m.includes("boom"))).toBe(true);
  });
});

describe("phone access URLs (accessUrls)", () => {
  const fakeInterfaces = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true }],
    eth0: [
      { address: "192.0.2.10", family: "IPv4", internal: false },
      { address: "fe80::1", family: "IPv6", internal: false },
    ],
    wlan0: [{ address: "198.51.100.7", family: "IPv4", internal: false }],
  };
  const off: RemoteConfig = { enabled: false, hosts: [], users: [] };

  it("lists only loopback for a loopback bind (never invents LAN addresses)", () => {
    const info = accessUrls("127.0.0.1", 4317, off, fakeInterfaces);
    expect(info.urls).toEqual([{ url: "http://127.0.0.1:4317/", kind: "local", loopback: true }]);
    expect(info.warning).toBeNull();
    expect(info.authEnabled).toBe(false);
  });

  it("advertises the bracketed IPv6 loopback for a ::1 bind, and treats it as local", () => {
    for (const bindHost of ["::1", "[::1]"]) {
      const info = accessUrls(bindHost, 4317, off, fakeInterfaces);
      expect(info.urls).toEqual([{ url: "http://[::1]:4317/", kind: "local", loopback: true }]);
      expect(info.warning).toBeNull();
    }
    expect(decideHost(off, "[::1]:4317", undefined)).toEqual({ kind: "local" });
    expect(decideHost(remoteOn, "::1", undefined)).toEqual({ kind: "local" });
  });

  it("advertises an IPv4-mapped loopback bind bracketed, not as plain 127.0.0.1", () => {
    for (const bindHost of ["::ffff:127.0.0.1", "[::ffff:127.0.0.1]", "::ffff:7f00:1"]) {
      const info = accessUrls(bindHost, 4317, off, fakeInterfaces);
      expect(info.urls).toEqual([{ url: `http://${bindHost.startsWith("[") ? bindHost : `[${bindHost}]`}:4317/`, kind: "local", loopback: true }]);
    }
    expect(decideHost(off, "[::ffff:127.0.0.1]:4317", undefined)).toEqual({ kind: "local" });
  });

  it("lists both loopback families for the :: wildcard", () => {
    const info = accessUrls("::", 4317, off, fakeInterfaces);
    expect(info.urls.map((u) => u.url)).toEqual([
      "http://127.0.0.1:4317/",
      "http://[::1]:4317/",
      "http://192.0.2.10:4317/",
      "http://198.51.100.7:4317/",
    ]);
    expect(info.urls[1]).toMatchObject({ kind: "local", loopback: true });
  });

  it("adds the tailnet phone URL when remote access is on and a host is known", () => {
    const info = accessUrls("127.0.0.1", 4317, remoteOn, fakeInterfaces);
    expect(info.urls.map((u) => u.url)).toEqual(["http://127.0.0.1:4317/", `https://${HOST}/`]);
    expect(info.urls[1]).toMatchObject({ kind: "phone", loopback: false });
    expect(info.authEnabled).toBe(true);
    expect(info.warning).toBeNull();
  });

  it("warns when phone access is on with no allowed users (auth off)", () => {
    const info = accessUrls("127.0.0.1", 4317, { enabled: true, hosts: [HOST], users: [] }, fakeInterfaces);
    expect(info.authEnabled).toBe(false);
    expect(info.warning).toMatch(/no Tailscale users are allowed/);
  });

  it("enumerates non-internal interface addresses only for a wildcard bind, with a no-sign-in warning", () => {
    const info = accessUrls("0.0.0.0", 4317, off, fakeInterfaces);
    expect(info.urls.map((u) => u.url)).toEqual([
      "http://127.0.0.1:4317/",
      "http://192.0.2.10:4317/",
      "http://198.51.100.7:4317/",
    ]);
    expect(info.urls[1]).toMatchObject({ kind: "network", loopback: false });
    expect(info.warning).toMatch(/no sign-in for direct connections/);
  });

  it("lists a specific non-loopback bind and warns", () => {
    const info = accessUrls("192.0.2.10", 4317, off, fakeInterfaces);
    expect(info.urls).toEqual([{ url: "http://192.0.2.10:4317/", kind: "network", loopback: false }]);
    expect(info.warning).toMatch(/no sign-in for direct connections/);
  });

  it("serves the same via GET /api/access from the configured bind, not request headers", async () => {
    app = createApp({ projectDir: dir, bind: { host: "127.0.0.1", port: 4317 }, remote: remoteOn });
    const res = await app.request("/api/access", { headers: { host: "127.0.0.1:4317" } });
    expect(res.status).toBe(200);
    const body = await res.json() as { urls: Array<{ url: string }>; warning: string | null };
    expect(body.urls.map((u) => u.url)).toEqual(["http://127.0.0.1:4317/", `https://${HOST}/`]);
    expect(body.warning).toBeNull();
  });
});
