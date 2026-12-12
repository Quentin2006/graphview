import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cpSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { requiredScope, TokenStore } from "./api-tokens.ts";
import { apiTokensPath, projectId } from "./engine/paths.ts";
import type { RemoteConfig } from "./remote.ts";

const HOST = "myhost.tailnet.ts.net";
const ME = "me@example.com";
const remoteOn: RemoteConfig = { enabled: true, hosts: [HOST], users: [ME] };

let configDir: string;
let dir: string;
let dataDir: string;
let store: TokenStore;
let now: Date;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "graphview-tokens-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-tokens-data-"));
  dir = mkdtempSync(join(tmpdir(), "graphview-tokens-proj-"));
  cpSync(new URL("../../fixtures/recipe-app", import.meta.url), dir, { recursive: true });
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  now = new Date("2026-01-01T00:00:00.000Z");
  store = new TokenStore({ now: () => now });
});

afterEach(() => {
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GRAPHVIEW_REQUIRE_API_TOKEN;
  delete process.env.GRAPHVIEW_HEADLESS_ALLOW_HOST;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const pid = () => projectId(dir);
const mount = (extra: Record<string, unknown> = {}) => createApp({ projectDir: dir, tokens: store, ...extra });
const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

describe("TokenStore", () => {
  it("mints a gv1 token, stores only its hash, and verifies it", async () => {
    const { token, info } = await store.create({ name: "ci", scopes: ["run"], projects: ["abc"] });
    expect(token).toMatch(/^gv1_[0-9a-f]{12}_[A-Za-z0-9_-]{43}$/);
    expect(info).not.toHaveProperty("hash");
    expect(info).toMatchObject({ name: "ci", scopes: ["run"], projects: ["abc"] });

    const raw = readFileSync(apiTokensPath(), "utf8");
    expect(raw).not.toContain(token);
    expect(raw).toContain(info.prefix);
    expect(statSync(apiTokensPath()).mode & 0o777).toBe(0o600);
    expect(statSync(configDir).mode & 0o777).toBe(0o700);

    expect(await store.verify(token)).toMatchObject({ name: "ci", scopes: ["run"], projects: ["abc"] });
    expect(await store.verify("gv1_000000000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toBeNull();
    expect(await store.verify("nonsense")).toBeNull();
  });

  it("rejects expired and revoked tokens", async () => {
    const expired = await store.create({ name: "old", scopes: ["read"], expiresAt: "2025-12-31T00:00:00.000Z" });
    const live = await store.create({ name: "live", scopes: ["read"] });
    expect(await store.verify(expired.token)).toBeNull();
    expect(await store.verify(live.token)).not.toBeNull();

    expect(await store.revoke(live.info.id)).toBe(true);
    expect(await store.revoke(live.info.id)).toBe(false);
    expect(await store.verify(live.token)).toBeNull();
  });

  it("writes lastUsedAt at most once an hour", async () => {
    const { token, info } = await store.create({ name: "ci", scopes: ["read"] });
    await store.verify(token);
    const first = (await store.list()).find((t) => t.id === info.id)?.lastUsedAt;
    expect(first).toBe(now.toISOString());
    now = new Date("2026-01-01T00:30:00.000Z");
    await store.verify(token);
    expect((await store.list()).find((t) => t.id === info.id)?.lastUsedAt).toBe(first);
    now = new Date("2026-01-01T02:00:00.000Z");
    await store.verify(token);
    expect((await store.list()).find((t) => t.id === info.id)?.lastUsedAt).toBe(now.toISOString());
  });

  it("accepts the in-memory env bootstrap without writing it to disk", async () => {
    const env = new TokenStore({ envToken: "gv1_envtoken", now: () => now });
    expect(await env.verify("gv1_envtoken")).toMatchObject({ scopes: ["read", "run", "admin"], projects: null });
    expect(await env.list()).toEqual([]);
  });
});

describe("v1 auth", () => {
  it("authenticates the digest, applies token project allowlists, and uses the cached run view", async () => {
    const run = {
      runView: async () => { throw new Error("digest must not use uncached runView"); },
      sidebarView: async () => ({
        status: "done", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T01:00:00.000Z",
        nodes: {}, inbox: [],
      }),
    };
    const app = mount({ engine: { run } as any });
    process.env.GRAPHVIEW_REQUIRE_API_TOKEN = "1";
    expect((await app.request("/api/v1/digest?since=2025-12-31T00:00:00.000Z")).status).toBe(401);
    // The UI path is the legacy family like every other UI call: headerless, even with token-required on.
    const uiResponse = await app.request("/api/digest?since=2025-12-31T00:00:00.000Z");
    expect(uiResponse.status).toBe(200);
    expect((await uiResponse.json()).events.filter((event: { kind: string }) => event.kind === "run-completed")).toHaveLength(2);

    const denied = await store.create({ name: "none", scopes: ["read"], projects: [] });
    const deniedResponse = await app.request("/api/v1/digest?since=2025-12-31T00:00:00.000Z", { headers: bearer(denied.token) });
    expect(deniedResponse.status).toBe(200);
    expect((await deniedResponse.json()).events).toEqual([]);

    const allowed = await store.create({ name: "one project", scopes: ["read"], projects: [pid()] });
    const allowedResponse = await app.request("/api/v1/digest?since=2025-12-31T00:00:00.000Z", { headers: bearer(allowed.token) });
    expect(allowedResponse.status).toBe(200);
    expect((await allowedResponse.json()).events.filter((event: { kind: string }) => event.kind === "run-completed")).toHaveLength(2);
  });

  it("serves the UI digest headerless under token-required mode, like other legacy UI routes", async () => {
    const run = {
      sidebarView: async () => ({
        status: "done", startedAt: "2026-01-01T00:00:00.000Z", finishedAt: "2026-01-01T01:00:00.000Z",
        nodes: {}, inbox: [],
      }),
    };
    const app = mount({ engine: { run } as any });
    process.env.GRAPHVIEW_REQUIRE_API_TOKEN = "1";
    const res = await app.request("/api/digest?since=2025-12-31T00:00:00.000Z");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.events.filter((event: { kind: string }) => event.kind === "run-completed")).toHaveLength(2);
    // Event ids are keyed by project id, not name.
    expect(body.events.every((event: { id: string }) => event.id.startsWith(`${pid()}/`))).toBe(true);
    // The v1 route stays token-gated in the same mode.
    expect((await app.request("/api/v1/digest?since=2025-12-31T00:00:00.000Z")).status).toBe(401);
  });

  it("digest never creates an engine: it only reads already-loaded ones", async () => {
    const get = vi.fn(async () => { throw new Error("digest must not create engines"); });
    const projects = {
      list: async () => [{ id: pid(), name: "proj", path: dir, isDefault: true, missing: false }],
      get,
      peek: async () => null, // nothing loaded yet
      add: async () => ({ ok: false as const, status: 400 as const, error: "nope" }),
      remove: async () => ({ ok: false as const, status: 404 as const, error: "nope" }),
      close: async () => {},
    };
    const app = mount({ projects: projects as any });
    for (const path of ["/api/digest", "/api/v1/digest"]) {
      const res = await app.request(`${path}?since=2025-12-31T00:00:00.000Z`);
      expect(res.status).toBe(200);
      expect((await res.json()).events).toEqual([]);
    }
    expect(get).not.toHaveBeenCalled();
  });

  it("serves health publicly", async () => {
    const res = await mount().request("/api/v1/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", apiVersion: 1 });
  });

  it("lets a headerless local request through and keeps legacy /api unchanged", async () => {
    const app = mount();
    expect((await app.request(`/api/v1/projects/${pid()}/graphs`)).status).toBe(200);
    process.env.GRAPHVIEW_REQUIRE_API_TOKEN = "1";
    expect((await app.request(`/api/v1/projects/${pid()}/graphs`)).status).toBe(401);
    expect((await app.request("/api/graphs")).status).toBe(200);
  });

  it("refuses a remote request without a token but accepts a valid one", async () => {
    const app = mount({ remote: remoteOn });
    const remote = { host: HOST, "tailscale-user-login": ME };
    expect((await app.request(`/api/v1/projects/${pid()}/graphs`, { headers: remote })).status).toBe(401);
    const { token } = await store.create({ name: "ci", scopes: ["read"] });
    expect((await app.request(`/api/v1/projects/${pid()}/graphs`, { headers: { ...remote, ...bearer(token) } })).status).toBe(200);
  });

  it("always rejects a present but invalid token, even locally", async () => {
    expect((await mount().request(`/api/v1/projects/${pid()}/graphs`, { headers: bearer("gv1_000000000000_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa") })).status).toBe(401);
    expect((await mount().request(`/api/v1/projects/${pid()}/graphs`, { headers: { authorization: "Basic abc" } })).status).toBe(401);
  });

  it("enforces scopes: read cannot write, run read covers export", async () => {
    const read = (await store.create({ name: "read", scopes: ["read"] })).token;
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const app = mount();
    const post = (token: string) => app.request(`/api/v1/projects/${pid()}/graphs/recipe-app-v1/run/pause`, { method: "POST", headers: bearer(token) });
    expect((await post(read)).status).toBe(403);
    expect((await post(run)).status).not.toBe(403);
    const exp = (token: string) => app.request(`/api/v1/projects/${pid()}/graphs/recipe-app-v1/export`, { headers: bearer(token) });
    expect((await exp(read)).status).toBe(403);
    expect((await exp(run)).status).toBe(200);
  });

  it("requires admin scope to write project secrets, like every other settings write", async () => {
    const read = (await store.create({ name: "read", scopes: ["read"] })).token;
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const put = (token: string, name = "DEPLOY_TOKEN") => mount().request(`/api/v1/projects/${pid()}/secrets/${name}`, {
      method: "PUT", headers: { ...bearer(token), "content-type": "application/json" }, body: JSON.stringify({ value: "sk-test-EXAMPLE-1234567890" }),
    });
    expect((await put(run)).status).toBe(403);
    expect((await put(read)).status).toBe(403);
    expect((await put(admin)).status).toBe(200);
    // Reads (names only) stay available to read scope.
    const list = await mount().request(`/api/v1/projects/${pid()}/secrets`, { headers: bearer(read) });
    expect(list.status).toBe(200);
    expect(JSON.stringify(await list.json())).not.toContain("sk-test");
  });

  it("confines a project-limited token to its project allowlist", async () => {
    const { token } = await store.create({ name: "ci", scopes: ["read"], projects: ["0000000000000000"] });
    expect((await mount().request(`/api/v1/projects/${pid()}/graphs`, { headers: bearer(token) })).status).toBe(403);
    const open = (await store.create({ name: "open", scopes: ["read"] })).token;
    expect((await mount().request(`/api/v1/projects/${pid()}/graphs`, { headers: bearer(open) })).status).toBe(200);
  });

  it("maps forwarded legacy errors to the v1 envelope", async () => {
    const { token } = await store.create({ name: "admin", scopes: ["admin"] });
    const res = await mount().request(`/api/v1/projects/${pid()}/graphs`, {
      method: "POST", headers: { ...bearer(token), "content-type": "application/json" }, body: "not json",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "validation", message: "body is not valid JSON" } });
  });

  it("gates host-risky run starts behind admin and an explicit allow-host opt-in", async () => {
    const graphPath = join(dir, ".graph/recipe-app-v1/graph.json");
    const graph = JSON.parse(readFileSync(graphPath, "utf8")) as { nodes: { id: string; isolation?: string }[] };
    graph.nodes[0]!.isolation = "host";
    writeFileSync(graphPath, JSON.stringify(graph));
    const riskyId = graph.nodes[0]!.id;
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const start = (token: string, allow: boolean) => mount().request(`/api/v1/projects/${pid()}/graphs/recipe-app-v1/run`, {
      method: "POST", headers: { ...bearer(token), ...(allow ? { "x-graphview-allow-host": "1" } : {}) },
    });
    const refused = await start(run, true);
    expect(refused.status).toBe(403);
    const refusedBody = await refused.json() as { error: { code: string; details: { nodes: string[] } } };
    expect(refusedBody.error.code).toBe("forbidden");
    expect(refusedBody.error.details.nodes).toContain(riskyId);
    expect((await start(admin, false)).status).toBe(403);
    // Allowed: the gate passes and the request reaches the engine check (no engine in this test).
    expect((await start(admin, true)).status).toBe(503);
    process.env.GRAPHVIEW_HEADLESS_ALLOW_HOST = "1";
    expect((await start(admin, false)).status).toBe(503);
  });

  it("gates encoded run paths the way Hono routes them", async () => {
    const graphPath = join(dir, ".graph/recipe-app-v1/graph.json");
    const graph = JSON.parse(readFileSync(graphPath, "utf8")) as { nodes: { id: string; isolation?: string }[] };
    graph.nodes[0]!.isolation = "host";
    writeFileSync(graphPath, JSON.stringify(graph));
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const start = (path: string, token: string) => mount().request(`/api/v1/projects/${pid()}${path}`, {
      method: "POST", headers: { ...bearer(token), "x-graphview-allow-host": "1" },
    });
    // Hono routes all of these to POST /graphs/recipe-app-v1/run.
    for (const path of ["/graphs/recipe-app-v1/%72un", "/graphs/recipe-app%2Dv1/run", "/graphs/x/../recipe-app-v1/run"]) {
      expect((await start(path, run)).status).toBe(403);
      expect((await start(path, admin)).status).toBe(503); // gate passed; no engine in this test
    }
  });

  it("requires admin for GitHub issue intake, which wields the server's gh credentials", async () => {
    expect(requiredScope("POST", `/api/v1/projects/${pid()}/github/issue`)).toBe("admin");
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const app = mount({
      ghRunner: async () => ({ ok: false, code: 1, stdout: "", stderr: "no gh in test" }),
      intakeFetch: async () => new Response("{}", { status: 404 }),
    });
    const post = (token: string) => app.request(`/api/v1/projects/${pid()}/github/issue`, {
      method: "POST", headers: { ...bearer(token), "content-type": "application/json" },
      body: JSON.stringify({ issue: "https://github.com/o/r/issues/1" }),
    });
    expect((await post(run)).status).toBe(403);
    expect((await post(admin)).status).not.toBe(403);
  });

  it("keeps run scope for the steering routes that start no execution", async () => {
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const post = (path: string) => mount().request(`/api/v1/projects/${pid()}${path}`, { method: "POST", headers: bearer(run) });
    // answer/messages are run-scope per the design; they reach the route and stop at the missing engine.
    for (const path of ["/graphs/recipe-app-v1/nodes/spec/answer", "/graphs/recipe-app-v1/nodes/spec/messages"]) {
      expect((await post(path)).status).toBe(503);
    }
  });

  it("requires admin for the v1 routes that execute host work regardless of the graph", async () => {
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const post = (path: string, token: string) => mount().request(`/api/v1/projects/${pid()}${path}`, { method: "POST", headers: bearer(token) });
    for (const path of [
      "/graphs/recipe-app-v1/nodes/spec/held",
      "/graphs/recipe-app-v1/architect/messages",
      "/automations/auto-1/run-now",
    ]) {
      expect((await post(path, run)).status).toBe(403);
      expect((await post(path, admin)).status).not.toBe(403);
    }
  });

  it("requires admin to create or update automations, which the scheduler runs without a request", async () => {
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const send = (token: string, method: string, path: string) => mount().request(`/api/v1/projects/${pid()}${path}`, {
      method, headers: { ...bearer(token), "content-type": "application/json" }, body: "{}",
    });
    for (const [method, path] of [["POST", "/automations"], ["PUT", "/automations/auto-1"]]) {
      expect((await send(run, method!, path!)).status).toBe(403);
      expect((await send(admin, method!, path!)).status).not.toBe(403);
    }
  });

  it("gives retry the same conditional host gate as run", async () => {
    const graphPath = join(dir, ".graph/recipe-app-v1/graph.json");
    const graph = JSON.parse(readFileSync(graphPath, "utf8")) as { nodes: { id: string; isolation?: string; mounts?: unknown[]; output?: { check?: string } }[] };
    // Container-only graph (the fixture has shell checks): a run token may retry.
    for (const node of graph.nodes) { delete node.isolation; delete node.mounts; if (node.output) delete node.output.check; }
    writeFileSync(graphPath, JSON.stringify(graph));
    const run = (await store.create({ name: "run", scopes: ["run"] })).token;
    const admin = (await store.create({ name: "admin", scopes: ["admin"] })).token;
    const retry = (token: string, allow = false) => mount().request(`/api/v1/projects/${pid()}/graphs/recipe-app-v1/nodes/spec/retry`, {
      method: "POST", headers: { ...bearer(token), ...(allow ? { "x-graphview-allow-host": "1" } : {}) },
    });
    expect((await retry(run)).status).toBe(503); // gate passed; no engine in this test
    graph.nodes[0]!.isolation = "host";
    writeFileSync(graphPath, JSON.stringify(graph));
    expect((await retry(run)).status).toBe(403);
    expect((await retry(admin)).status).toBe(403);
    expect((await retry(admin, true)).status).toBe(503);
  });
});
