// Preview portal: /preview/<projectId>/... proxies only to the project's configured 127.0.0.1 port,
// behind the same host/identity auth as the app, and never forwards Graphview credentials.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { DevServerStore } from "./dev-servers.ts";
import { TokenStore } from "./api-tokens.ts";
import { projectId } from "./engine/paths.ts";

interface Received { method?: string; url?: string; headers: Record<string, string | string[] | undefined>; body: string }

let dir: string;
let config: string;
let upstream: Server;
let upstreamPort: number;
let received: Received[];

const pid = () => projectId(dir);
const base = () => `/preview/${pid()}`;

beforeEach(async () => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-portal-")));
  config = realpathSync(mkdtempSync(join(tmpdir(), "graphview-portal-config-")));
  received = [];
  upstream = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      received.push({ method: req.method, url: req.url, headers: req.headers, body });
      res.setHeader("content-type", "text/html");
      res.setHeader("set-cookie", "dev=1");
      res.end(`upstream ${req.method} ${req.url}`);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  upstreamPort = (upstream.address() as AddressInfo).port;
});

afterEach(async () => {
  delete process.env.GRAPHVIEW_REQUIRE_API_TOKEN;
  await new Promise<void>((resolve) => upstream.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
  rmSync(config, { recursive: true, force: true });
});

const appWith = async (opts: { port?: number | null; remote?: Parameters<typeof createApp>[0]["remote"]; tokens?: TokenStore } = {}) => {
  const devServers = new DevServerStore(join(config, "dev-servers.json"));
  if (opts.port !== undefined && opts.port !== null) await devServers.set(pid(), { port: opts.port });
  return createApp({ projectDir: dir, devServers, ...(opts.remote ? { remote: opts.remote } : {}), ...(opts.tokens ? { tokens: opts.tokens } : {}) });
};

describe("preview portal", () => {
  it("404s for an unknown project and for a project with no dev server", async () => {
    const app = await appWith();
    expect((await app.request("/preview/0000000000000000/")).status).toBe(404);
    const none = await app.request(`${base()}/`);
    expect(none.status).toBe(404);
    expect(await none.text()).toContain("no dev server");
  });

  it("redirects the bare project URL to the slash form", async () => {
    const app = await appWith({ port: upstreamPort });
    const res = await app.request(base());
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`${base()}/`);
  });

  it("proxies GET path and query to the configured loopback port", async () => {
    const app = await appWith({ port: upstreamPort });
    const res = await app.request(`${base()}/hello/world?x=1&y=two`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("upstream GET /hello/world?x=1&y=two");
    expect(received).toHaveLength(1);
    expect(received[0]!.headers.host).toBe(`127.0.0.1:${upstreamPort}`);
  });

  it("proxies POST bodies and methods", async () => {
    const app = await appWith({ port: upstreamPort });
    const res = await app.request(`${base()}/api/save`, { method: "POST", headers: { "content-type": "application/json" }, body: '{"a":1}' });
    expect(res.status).toBe(200);
    expect(received[0]!.method).toBe("POST");
    expect(received[0]!.body).toBe('{"a":1}');
  });

  it("never lets the URL choose the host or port", async () => {
    const app = await appWith({ port: upstreamPort });
    const res = await app.request(`${base()}//evil.example/steal?port=1`);
    expect(res.status).toBe(200);
    expect(received[0]!.headers.host).toBe(`127.0.0.1:${upstreamPort}`);
    expect(received[0]!.url).toBe("//evil.example/steal?port=1");
  });

  it("does not forward Graphview's authorization or cookies upstream (nor dev cookies back)", async () => {
    const tokens = new TokenStore({ path: join(config, "tokens.json"), envToken: "secret-token" });
    const app = await appWith({ port: upstreamPort, tokens });
    const res = await app.request(`${base()}/`, { headers: { authorization: "Bearer secret-token", cookie: "graphview=1" } });
    expect(res.status).toBe(200);
    expect(received[0]!.headers.authorization).toBeUndefined();
    expect(received[0]!.headers.cookie).toBeUndefined();
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("rejects a bad bearer token instead of proxying it", async () => {
    const tokens = new TokenStore({ path: join(config, "tokens.json"), envToken: "secret-token" });
    const app = await appWith({ port: upstreamPort, tokens });
    const res = await app.request(`${base()}/`, { headers: { authorization: "Bearer wrong" } });
    expect(res.status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it("requires a token when GRAPHVIEW_REQUIRE_API_TOKEN=1", async () => {
    process.env.GRAPHVIEW_REQUIRE_API_TOKEN = "1";
    const app = await appWith({ port: upstreamPort });
    expect((await app.request(`${base()}/`)).status).toBe(401);
    expect(received).toHaveLength(0);
  });

  it("refuses a remote host without an allowed Tailscale identity", async () => {
    const remote = { enabled: true, hosts: ["graphview.example.com"], users: ["me@example.com"] };
    const app = await appWith({ port: upstreamPort, remote });
    const res = await app.request(`${base()}/`, { headers: { host: "graphview.example.com" } });
    expect(res.status).toBe(403);
    expect(received).toHaveLength(0);
  });

  it("allows an allowed remote identity (the phone path) and a disallowed one is refused", async () => {
    const remote = { enabled: true, hosts: ["graphview.example.com"], users: ["me@example.com"] };
    const app = await appWith({ port: upstreamPort, remote });
    const ok = await app.request(`${base()}/phone`, { headers: { host: "graphview.example.com", "tailscale-user-login": "me@example.com" } });
    expect(ok.status).toBe(200);
    const denied = await app.request(`${base()}/phone`, { headers: { host: "graphview.example.com", "tailscale-user-login": "other@example.com" } });
    expect(denied.status).toBe(403);
    expect(received).toHaveLength(1);
  });
});

describe("dev server setting", () => {
  it("round-trips a port and rejects invalid ones", async () => {
    const app = await appWith();
    const put = (port: unknown) => app.request(`/api/projects/${pid()}/dev-server`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ port }),
    });
    for (const bad of [0, 70000, "3000", 3.5]) expect((await put(bad)).status).toBe(400);
    const saved = await put(5173);
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ devServer: { port: 5173 } });
    const got = await app.request(`/api/projects/${pid()}/dev-server`);
    expect(await got.json()).toEqual({ devServer: { port: 5173 } });
    expect((await put(null)).status).toBe(200);
    const cleared = await app.request(`/api/projects/${pid()}/dev-server`);
    expect(await cleared.json()).toEqual({ devServer: null });
  });

  it("404s for an unknown project", async () => {
    const app = await appWith();
    expect((await app.request("/api/projects/0000000000000000/dev-server")).status).toBe(404);
  });
});
