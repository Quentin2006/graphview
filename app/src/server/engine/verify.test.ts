// Browser verify helpers and the capture run, with a fake driver; one real-browser smoke test that skips without
// a Chromium.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import type { Browser, BrowserContext } from "playwright-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { LaneInspection } from "./podman.ts";
import { projectDataDir } from "./paths.ts";
import { sniffImage } from "../uploads.ts";
import {
  assembleVerdict, BASE_LAUNCH_ARGS, BrowserUnavailableError, findChromium, lockOrigin, MAX_REDIRECTS, normalizeVerifyPath,
  requestAllowed, resolveTarget, runBrowserVerify, SWEEP_MIN_AGE_MS, sweepBrowserProfiles, verifyPathProblem,
  type BrowserDriver, type CaptureInput, type LaunchOptions,
} from "./verify.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

let dir: string;
let dataDir: string;
let configDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-verify-"));
  dataDir = mkdtempSync(join(tmpdir(), "graphview-verify-data-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-verify-config-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
});
afterEach(() => {
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GRAPHVIEW_CONFIG_DIR;
});

const laneInspection = (published: LaneInspection["published"]): LaneInspection =>
  ({ name: "lane-1", status: "running", image: "img", labels: {}, processes: [], listening: [], published });

// ---- fakes ---------------------------------------------------------------------------------------------------

type Handler = (arg: never) => Promise<void> | void;
function fakeContext(cookies: (url: string) => Array<{ name: string; value: string }> = () => []) {
  const routes: Handler[] = [];
  const sockets: Handler[] = [];
  const ctx = {
    route: async (_url: unknown, h: Handler) => { routes.push(h); },
    routeWebSocket: async (_url: unknown, h: Handler) => { sockets.push(h); },
    cookies: async (url: string) => cookies(url),
  } as unknown as Pick<BrowserContext, "route" | "routeWebSocket" | "cookies">;
  return { ctx, routes, sockets };
}

function fakeDriver(over: Partial<BrowserDriver> = {}) {
  const launched: LaunchOptions[] = [];
  const captured: CaptureInput[] = [];
  const { ctx } = fakeContext();
  let closed = 0;
  const browser = { close: async () => { closed++; } } as unknown as Browser;
  const driver: BrowserDriver = {
    launch: async (opts) => { launched.push(opts); return browser; },
    newContext: async () => ctx as unknown as BrowserContext,
    capture: async (_ctx, input) => {
      captured.push(input);
      return { screenshot: PNG, deterministic: { consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: 0, offOriginRequests: [] } };
    },
    ...over,
  };
  return { driver, launched, captured, closed: () => closed };
}

// ---- pure helpers --------------------------------------------------------------------------------------------

describe("verify path validation", () => {
  it("accepts path and query only", () => {
    for (const ok of [undefined, "/", "/app", "/app?tab=1&x=two"]) {
      expect(verifyPathProblem(ok), String(ok)).toBeNull();
      expect(normalizeVerifyPath(ok)).toBe(ok ?? "/");
    }
  });

  it("rejects hosts, schemes, userinfo, fragments and controls", () => {
    for (const bad of ["relative", "", "http://evil.example/x", "//evil.example/x", "/\\evil.example/x", "/app#frag", "javascript:alert(1)", "/a\u0000b"]) {
      expect(verifyPathProblem(bad), JSON.stringify(bad)).not.toBeNull();
    }
    expect(() => normalizeVerifyPath("http://evil.example/")).toThrow(/must start with/);
  });
});

describe("requestAllowed", () => {
  const origin = "http://127.0.0.1:3000";

  it("allows only the target origin (and its WebSockets) plus data:/blob:", () => {
    expect(requestAllowed("http://127.0.0.1:3000/app.js", origin)).toBe(true);
    expect(requestAllowed("http://127.0.0.1:3000/redirect?to=x", origin)).toBe(true);
    expect(requestAllowed("ws://127.0.0.1:3000/socket", origin)).toBe(true);
    expect(requestAllowed("data:text/html,hi", origin)).toBe(true);
    expect(requestAllowed("blob:http://127.0.0.1:3000/abc", origin)).toBe(true);
  });

  it("refuses another port, another host, file:, wss: on http: and garbage", () => {
    expect(requestAllowed("http://127.0.0.1:3001/x", origin)).toBe(false);
    expect(requestAllowed("http://169.254.169.254/latest/meta-data", origin)).toBe(false);
    expect(requestAllowed("https://127.0.0.1:3000/x", origin)).toBe(false);
    expect(requestAllowed("ws://127.0.0.1:3001/socket", origin)).toBe(false);
    expect(requestAllowed("wss://127.0.0.1:3000/socket", origin)).toBe(false);
    expect(requestAllowed("file:///etc/passwd", origin)).toBe(false);
    expect(requestAllowed("not a url", origin)).toBe(false);
  });
});

describe("resolveTarget", () => {
  it("uses 127.0.0.1:<port> for a host node", async () => {
    expect(await resolveTarget(5173, { kind: "host" })).toEqual({ origin: "http://127.0.0.1:5173", path: "/", url: "http://127.0.0.1:5173/" });
    expect((await resolveTarget(5173, { kind: "host" }, "/app?x=1")).url).toBe("http://127.0.0.1:5173/app?x=1");
  });

  it("maps a declared container port through a fresh inspection", async () => {
    const target = await resolveTarget(3000, { kind: "container", lane: "lane-1" }, "/ui", async () => laneInspection([
      { containerPort: 3000, hostPort: 49153, hostIp: "127.0.0.1" },
      { containerPort: 5173, hostPort: null, hostIp: "127.0.0.1" },
    ]));
    expect(target.origin).toBe("http://127.0.0.1:49153");
    expect(target.url).toBe("http://127.0.0.1:49153/ui");
  });

  it("names the published ports when the declared one is not published", async () => {
    await expect(resolveTarget(5173, { kind: "container", lane: "lane-1" }, "/", async () => laneInspection([
      { containerPort: 3000, hostPort: 49153, hostIp: "127.0.0.1" },
    ]))).rejects.toThrow(/port 5173 is not published.*3000->49153.*0\.0\.0\.0:5173/);
  });

  it("refuses a bad port or path before inspecting anything", async () => {
    let inspected = false;
    const inspect = async () => { inspected = true; return laneInspection([]); };
    for (const port of [0, 80, 1023, 1.5, 70000]) await expect(resolveTarget(port, { kind: "container", lane: "lane-1" }, "/", inspect)).rejects.toThrow(/port/);
    await expect(resolveTarget(3000, { kind: "container", lane: "lane-1" }, "//evil/", inspect)).rejects.toThrow(/host/);
    expect(inspected).toBe(false);
  });
});

describe("assembleVerdict", () => {
  const base = { deterministic: { consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: 0, offOriginRequests: [] } };

  it("passes a clean capture", () => {
    expect(assembleVerdict(base, {})).toEqual({ verdict: "pass", reasons: [] });
  });

  it("fails on HTTP >= 400, console/page errors and missing expected text", () => {
    expect(assembleVerdict({ ...base, deterministic: { ...base.deterministic, status: 404 } }, {}).verdict).toBe("fail");
    const consoleErr = { ...base, deterministic: { ...base.deterministic, consoleErrors: ["boom"] } };
    expect(assembleVerdict(consoleErr, {}).reasons).toContain("console error: boom");
    expect(assembleVerdict(consoleErr, { allowConsoleErrors: true }).verdict).toBe("pass");
    expect(assembleVerdict({ ...base, deterministic: { ...base.deterministic, pageErrors: ["crashed"] } }, {}).verdict).toBe("fail");
    const noText = assembleVerdict({ ...base, deterministic: { ...base.deterministic, expectTextOk: false } }, { expectText: "Save" });
    expect(noText.verdict).toBe("fail");
    expect(noText.reasons.join()).toMatch(/"Save"/);
  });

  it("fails on an off-origin request, but not on blocked requests alone", () => {
    const off = { ...base, deterministic: { ...base.deterministic, offOriginRequests: ["http://169.254.169.254/latest"] } };
    expect(assembleVerdict(off, {}).reasons).toEqual(["request outside the target origin: http://169.254.169.254/latest"]);
    expect(assembleVerdict({ ...base, deterministic: { ...base.deterministic, blockedRequests: 3 } }, {}).verdict).toBe("pass");
  });

  it("holds instead of failing when the browser is unavailable", () => {
    const out = assembleVerdict({ ...base, errorKind: "browser-unavailable", error: "no Chromium" }, {});
    expect(out).toEqual({ verdict: "error", reasons: ["no Chromium"] });
    expect(assembleVerdict({ ...base, errorKind: "timeout", error: "Timeout 60000ms exceeded" }, {}).verdict).toBe("fail");
  });
});

describe("findChromium", () => {
  it("prefers GRAPHVIEW_CHROMIUM_PATH, then the usual names on PATH", () => {
    expect(findChromium({ GRAPHVIEW_CHROMIUM_PATH: "/opt/chrome", PATH: "/usr/bin" }, () => true)).toBe("/opt/chrome");
    expect(findChromium({ PATH: "/a:/b" }, (p) => p === "/b/chromium-browser")).toBe("/b/chromium-browser");
    expect(findChromium({ PATH: "/a:/b" }, () => false)).toBeNull();
    expect(findChromium({ PATH: "" }, () => true)).toBeNull();
  });
});

// ---- origin lock ---------------------------------------------------------------------------------------------

describe("lockOrigin", () => {
  const ok = { status: () => 200, headers: () => ({}) };
  const redirect = (to: string, status = 302) => ({ status: () => status, headers: () => ({ location: to }) });

  it("continues the target origin and refuses everything else, counting blocks", async () => {
    const { ctx, routes, sockets } = fakeContext();
    const lock = await lockOrigin(ctx, "http://127.0.0.1:3000");
    const calls: string[] = [];
    const route = (url: string, response: unknown = ok) => ({
      request: () => ({ url: () => url, method: () => "GET", postDataBuffer: () => null, headers: () => ({}) }),
      fetch: async (o: { url?: string } = {}) => { calls.push(`fetch ${o.url ?? url}`); return response; },
      fulfill: async (o: { status?: number; response?: unknown }) => { calls.push(o.response ? `fulfilled ${url}` : `refused ${url} ${o.status}`); },
      continue: async () => { calls.push(`continue ${url}`); },
      abort: async (code?: string) => { calls.push(`abort ${url} ${code}`); },
    });
    await routes[0]!(route("http://127.0.0.1:3000/app.js") as never);
    await routes[0]!(route("http://127.0.0.1:3001/other") as never);
    await routes[0]!(route("http://169.254.169.254/latest") as never);
    expect(calls).toEqual([
      "fetch http://127.0.0.1:3000/app.js",
      "fulfilled http://127.0.0.1:3000/app.js",
      "refused http://127.0.0.1:3001/other 204",
      "refused http://169.254.169.254/latest 204",
    ]);
    const ws = (url: string) => ({
      url: () => url,
      connectToServer: () => { calls.push(`connect ${url}`); },
      close: async () => { calls.push(`close ${url}`); },
    });
    await sockets[0]!(ws("ws://127.0.0.1:3000/socket") as never);
    await sockets[0]!(ws("ws://127.0.0.1:3001/socket") as never);
    expect(calls.slice(4)).toEqual(["connect ws://127.0.0.1:3000/socket", "close ws://127.0.0.1:3001/socket"]);
    expect(lock.blockedRequests()).toBe(3);
    expect([...lock.blockedUrls()].sort()).toEqual(["http://127.0.0.1:3001/other", "http://169.254.169.254/latest", "ws://127.0.0.1:3001/socket"]);
  });

  it("walks a redirect chain and refuses the first hop off the origin", async () => {
    const { ctx, routes } = fakeContext();
    const lock = await lockOrigin(ctx, "http://127.0.0.1:3000");
    const calls: string[] = [];
    const hops: Record<string, unknown> = {
      "http://127.0.0.1:3000/a": redirect("/b"),
      "http://127.0.0.1:3000/b": redirect("http://127.0.0.1:3001/escape"),
    };
    const route = {
      request: () => ({ url: () => "http://127.0.0.1:3000/a", method: () => "GET", postDataBuffer: () => null, headers: () => ({}) }),
      fetch: async (o: { url?: string } = {}) => { const u = o.url ?? "http://127.0.0.1:3000/a"; calls.push(`fetch ${u}`); return hops[u]; },
      fulfill: async (o: { status?: number; response?: unknown }) => { calls.push(o.response ? "fulfilled" : `refused ${o.status}`); },
      continue: async (o: { url?: string } = {}) => { calls.push(`continue ${o.url}`); },
      abort: async () => { calls.push("abort"); },
    };
    await routes[0]!(route as never);
    expect(calls).toEqual(["fetch http://127.0.0.1:3000/a", "fetch http://127.0.0.1:3000/b", "refused 204"]);
    expect(lock.blockedRequests()).toBe(1);
    expect([...lock.blockedUrls()]).toEqual(["http://127.0.0.1:3001/escape"]);
  });

  it("recomputes the Cookie header per hop from the jar instead of replaying the original", async () => {
    const jar: Record<string, Array<{ name: string; value: string }>> = {
      "http://127.0.0.1:3000/a": [{ name: "first", value: "a" }],
      "http://127.0.0.1:3000/b": [{ name: "first", value: "a" }, { name: "hop", value: "1" }],
    };
    const { ctx, routes } = fakeContext((url) => jar[url] ?? []);
    await lockOrigin(ctx, "http://127.0.0.1:3000");
    const hops: Record<string, unknown> = { "http://127.0.0.1:3000/a": redirect("/b"), "http://127.0.0.1:3000/b": ok };
    const sent: Array<string | undefined> = [];
    const route = {
      request: () => ({ url: () => "http://127.0.0.1:3000/a", method: () => "GET", postDataBuffer: () => null, headers: () => ({ cookie: "first=a" }) }),
      fetch: async (o: { url?: string; headers?: Record<string, string> } = {}) => {
        const u = o.url ?? "http://127.0.0.1:3000/a";
        sent.push(o.headers?.cookie);
        return hops[u];
      },
      fulfill: async () => { /* done */ },
      continue: async () => { /* not reached */ },
      abort: async () => { /* fallback */ },
    };
    await routes[0]!(route as never);
    expect(sent).toEqual([undefined, "first=a; hop=1"]);
  });

  it("fulfills the final response of an on-origin chain", async () => {
    const { ctx, routes } = fakeContext();
    await lockOrigin(ctx, "http://127.0.0.1:3000");
    const calls: string[] = [];
    const hops: Record<string, unknown> = { "http://127.0.0.1:3000/a": redirect("/done"), "http://127.0.0.1:3000/done": ok };
    const route = {
      request: () => ({ url: () => "http://127.0.0.1:3000/a", method: () => "GET", postDataBuffer: () => null, headers: () => ({}) }),
      fetch: async (o: { url?: string } = {}) => hops[o.url ?? "http://127.0.0.1:3000/a"],
      fulfill: async (o: { response?: unknown }) => { calls.push(o.response ? "fulfilled" : "refused"); },
      continue: async () => { calls.push("continue"); },
      abort: async () => { calls.push("abort"); },
    };
    await routes[0]!(route as never);
    expect(calls).toEqual(["fulfilled"]);
  });

  it("turns a POST into a bodyless GET on 301/302/303, and keeps method and body on 307/308", async () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const { ctx, routes } = fakeContext();
      await lockOrigin(ctx, "http://127.0.0.1:3000");
      const calls: string[] = [];
      const hops: Record<string, unknown> = { "http://127.0.0.1:3000/a": redirect("/b", status), "http://127.0.0.1:3000/b": ok };
      const route = {
        request: () => ({
          url: () => "http://127.0.0.1:3000/a", method: () => "POST",
          postDataBuffer: () => Buffer.from("payload"), headers: () => ({ "content-type": "text/plain", "content-length": "7" }),
        }),
        fetch: async (o: { url?: string; method?: string; postData?: string | Buffer; headers?: Record<string, string> } = {}) => {
          const u = o.url ?? "http://127.0.0.1:3000/a";
          const method = o.method ?? "POST";
          const body = o.postData !== undefined ? String(o.postData) : "payload";
          const headers = o.headers ? Object.keys(o.headers).sort().join(",") || "(none)" : "original";
          calls.push(`${u} ${method} ${body} ${headers}`);
          return hops[u];
        },
        fulfill: async () => { calls.push("fulfilled"); },
        continue: async () => { calls.push("continue"); },
        abort: async () => { calls.push("abort"); },
      };
      await routes[0]!(route as never);
      const keeps = status === 307 || status === 308;
      expect(calls, String(status)).toEqual([
        "http://127.0.0.1:3000/a POST payload original",
        keeps ? "http://127.0.0.1:3000/b POST payload content-length,content-type" : "http://127.0.0.1:3000/b GET  (none)",
        "fulfilled",
      ]);
    }
  });

  it("refuses a redirect chain longer than MAX_REDIRECTS", async () => {
    const { ctx, routes } = fakeContext();
    const lock = await lockOrigin(ctx, "http://127.0.0.1:3000");
    let fetched = 0;
    const route = {
      request: () => ({ url: () => "http://127.0.0.1:3000/r0", method: () => "GET", postDataBuffer: () => null, headers: () => ({}) }),
      fetch: async (o: { url?: string } = {}) => {
        fetched++;
        const n = Number(new URL(o.url ?? "http://127.0.0.1:3000/r0").pathname.slice(2));
        return redirect(`/r${n + 1}`);
      },
      fulfill: async () => { /* refused */ },
      continue: async () => { /* not reached */ },
      abort: async () => { /* fallback */ },
    };
    await routes[0]!(route as never);
    expect(fetched).toBe(MAX_REDIRECTS + 1);
    expect(lock.blockedRequests()).toBe(1);
    expect([...lock.blockedUrls()]).toEqual([`http://127.0.0.1:3000/r${MAX_REDIRECTS + 1}`]);
  });
});

// ---- the capture run -----------------------------------------------------------------------------------------

describe("runBrowserVerify", () => {
  it("captures with an ephemeral profile and always closes the browser", async () => {
    const fake = fakeDriver();
    const out = await runBrowserVerify({
      projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port: 4321, path: "/app?x=1" }, verifyRunner: fake.driver,
    });
    expect(out.verdict.verdict).toBe("pass");
    expect(out.target?.url).toBe("http://127.0.0.1:4321/app?x=1");
    expect(fake.launched).toHaveLength(1);
    expect(fake.launched[0]!.args).toEqual([...BASE_LAUNCH_ARGS]);
    expect(fake.launched[0]!.env.PATH).toBe(process.env.PATH ?? "");
    const home = fake.launched[0]!.env.HOME;
    expect(home.startsWith(join(projectDataDir(dir), "graphs", "graph-a", "browser-profile-"))).toBe(true);
    expect(existsSync(home!)).toBe(false);
    expect(fake.closed()).toBe(1);
    expect(fake.captured[0]!.target.origin).toBe("http://127.0.0.1:4321");
    expect(out.deterministic.blockedRequests).toBe(0);
  });

  it("maps a missing browser to an error verdict, not a retryable fail", async () => {
    const fake = fakeDriver({ launch: async () => { throw new BrowserUnavailableError("no Chromium found"); } });
    const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port: 4321 }, verifyRunner: fake.driver });
    expect(out.errorKind).toBe("browser-unavailable");
    expect(out.verdict).toEqual({ verdict: "error", reasons: ["no Chromium found"] });
  });

  it("reports an unpublished container port without launching", async () => {
    const fake = fakeDriver();
    const out = await runBrowserVerify({
      projectDir: dir, graph: "graph-a", scope: { kind: "container", lane: "lane-1" }, spec: { port: 3000 },
      inspect: async () => laneInspection([]), verifyRunner: fake.driver,
    });
    expect(out.errorKind).toBe("target-unreachable");
    expect(out.verdict.verdict).toBe("fail");
    expect(out.error).toMatch(/not published/);
    expect(fake.launched).toHaveLength(0);
  });

  it("resolves a container port from the lane's fresh port map", async () => {
    const fake = fakeDriver();
    const out = await runBrowserVerify({
      projectDir: dir, graph: "graph-a", scope: { kind: "container", lane: "lane-1" }, spec: { port: 3000 },
      inspect: async () => laneInspection([{ containerPort: 3000, hostPort: 49153, hostIp: "127.0.0.1" }]), verifyRunner: fake.driver,
    });
    expect(out.target?.origin).toBe("http://127.0.0.1:49153");
  });

  it("sweeps leftover profiles at startup, keeping evidence and live captures", async () => {
    const graphs = join(projectDataDir(dir), "graphs", "graph-a");
    for (const name of ["browser-profile-old-a", "browser-profile-old-b", "browser-profile-live", "evidence"]) mkdirSync(join(graphs, name), { recursive: true });
    const old = new Date(Date.now() - 2 * SWEEP_MIN_AGE_MS);
    for (const name of ["browser-profile-old-a", "browser-profile-old-b"]) utimesSync(join(graphs, name), old, old);
    expect((await sweepBrowserProfiles(dir, "graph-a")).sort()).toEqual(["browser-profile-old-a", "browser-profile-old-b"]);
    expect(readdirSync(graphs).sort()).toEqual(["browser-profile-live", "evidence"]);
  });

  it("refuses a graph name that could escape the data dir", async () => {
    await expect(sweepBrowserProfiles(dir, "..")).rejects.toThrow(/bad graph name/);
    const fake = fakeDriver();
    const out = await runBrowserVerify({ projectDir: dir, graph: "../x", scope: { kind: "host" }, spec: { port: 4321 }, verifyRunner: fake.driver });
    expect(out.verdict.verdict).toBe("fail");
    expect(out.error).toMatch(/bad graph name/);
    expect(fake.launched).toHaveLength(0);
  });

  it("reports a profile it cannot create instead of throwing", async () => {
    const graphs = join(projectDataDir(dir), "graphs");
    mkdirSync(graphs, { recursive: true });
    writeFileSync(join(graphs, "graph-a"), "not a directory");
    const fake = fakeDriver();
    const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port: 4321 }, verifyRunner: fake.driver });
    expect(out.verdict.verdict).toBe("fail");
    expect(out.error).toMatch(/ENOTDIR|not a directory/i);
    expect(fake.launched).toHaveLength(0);
    expect(fake.closed()).toBe(0);
  });

  it("closes the page as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const fake = fakeDriver({
      capture: async (_ctx, input) => {
        // Stand in for a navigation that only ends when the page closes.
        await new Promise<void>((settle) => {
          if (input.signal?.aborted) settle();
          input.signal?.addEventListener("abort", () => settle(), { once: true });
        });
        return { deterministic: { consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: 0, offOriginRequests: [] }, error: "aborted", errorKind: "timeout" };
      },
    });
    const pending = runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port: 4321 }, verifyRunner: fake.driver, signal: controller.signal });
    controller.abort();
    const out = await pending;
    expect(out.verdict.verdict).toBe("fail");
    expect(out.verdict.reasons).toContain("aborted");
    expect(fake.closed()).toBe(1);
  });
});

// ---- one real-browser smoke ----------------------------------------------------------------------------------

const realChromium = (() => {
  try { return existsSync(chromium.executablePath()) || findChromium() !== null; } catch { return false; }
})();

describe("real browser smoke", () => {
  it.skipIf(!realChromium)("captures a PNG, the title, console errors and the expected text", async () => {
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end("<html><head><title>Verify smoke</title></head><body><h1>hello verify</h1><script>console.error('boom from page')</script></body></html>");
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const port = (server.address() as AddressInfo).port;
    try {
      const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port, expectText: "hello verify" } });
      expect(out.deterministic.status).toBe(200);
      expect(out.deterministic.title).toBe("Verify smoke");
      expect(out.deterministic.consoleErrors.join("\n")).toMatch(/boom from page/);
      expect(out.deterministic.expectTextOk).toBe(true);
      expect(sniffImage(out.screenshot!)).toBe("image/png");
      expect(out.verdict.verdict).toBe("fail");
      const relaxed = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port, allowConsoleErrors: true } });
      expect(relaxed.verdict.verdict).toBe("pass");
    } finally {
      await new Promise<void>((done) => server.close(() => done()));
    }
  }, 60_000);

  // The finding this guards: context.route() only sees the first URL of a redirect chain, so a 302 from the
  // allowed origin to a second origin used to be followed. With the hop walk, the second origin is never contacted.
  it.skipIf(!realChromium)("does not follow a 302 from the target origin to another origin", async () => {
    const hits: string[] = [];
    const elsewhere = createServer((req, res) => {
      hits.push(req.url ?? "");
      res.setHeader("content-type", "text/html");
      res.end("<title>elsewhere</title><h1>ESCAPED</h1>");
    });
    await new Promise<void>((ready) => elsewhere.listen(0, "127.0.0.1", ready));
    const elsewherePort = (elsewhere.address() as AddressInfo).port;
    const target = createServer((req, res) => {
      if ((req.url ?? "").startsWith("/redirect")) {
        res.statusCode = 302;
        res.setHeader("location", `http://127.0.0.1:${elsewherePort}/landed`);
        res.end();
        return;
      }
      res.setHeader("content-type", "text/html");
      res.end("<title>target</title><h1>target</h1>");
    });
    await new Promise<void>((ready) => target.listen(0, "127.0.0.1", ready));
    const port = (target.address() as AddressInfo).port;
    try {
      const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port, path: "/redirect" } });
      expect(hits).toEqual([]);
      expect(out.deterministic.blockedRequests).toBe(1);
      expect(out.deterministic.title).not.toBe("elsewhere");
      expect(out.verdict.verdict).toBe("fail");
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
      await new Promise<void>((done) => elsewhere.close(() => done()));
    }
  }, 60_000);

  it.skipIf(!realChromium)("an app that only references a cross-origin CDN still passes", async () => {
    const cdn = createServer((_req, res) => { res.setHeader("content-type", "text/css"); res.end("body { color: red }"); });
    await new Promise<void>((ready) => cdn.listen(0, "127.0.0.1", ready));
    const cdnPort = (cdn.address() as AddressInfo).port;
    const target = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end(`<html><head><title>cdn</title><link rel="stylesheet" href="http://127.0.0.1:${cdnPort}/x.css"></head><body><h1>hello</h1></body></html>`);
    });
    await new Promise<void>((ready) => target.listen(0, "127.0.0.1", ready));
    const port = (target.address() as AddressInfo).port;
    try {
      const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port, expectText: "hello" } });
      expect(out.deterministic.blockedRequests).toBe(1);
      expect(out.deterministic.offOriginRequests).toEqual([]);
      expect(out.verdict).toEqual({ verdict: "pass", reasons: [] });
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
      await new Promise<void>((done) => cdn.close(() => done()));
    }
  }, 60_000);

  // A hop fetch replays the original request's Cookie header, so a cookie a redirect hop set never reached the
  // next hop even though the context jar had it.
  it.skipIf(!realChromium)("sends a cookie set by a redirect hop to the next hop", async () => {
    let landed: string | undefined;
    const target = createServer((req, res) => {
      const url = req.url ?? "";
      if (url.startsWith("/start")) { res.statusCode = 302; res.setHeader("location", "/mid"); res.end(); return; }
      if (url.startsWith("/mid")) {
        res.statusCode = 302;
        res.setHeader("location", "/landed");
        res.setHeader("set-cookie", "hop=1; Path=/");
        res.end();
        return;
      }
      landed = req.headers.cookie;
      res.setHeader("content-type", "text/html");
      res.end("<title>landed</title>");
    });
    await new Promise<void>((ready) => target.listen(0, "127.0.0.1", ready));
    const port = (target.address() as AddressInfo).port;
    const browser = await chromium.launch({ executablePath: findChromium() ?? chromium.executablePath(), headless: true, args: [...BASE_LAUNCH_ARGS] });
    try {
      const context = await browser.newContext();
      await context.addCookies([{ name: "first", value: "a", domain: "127.0.0.1", path: "/" }]);
      await lockOrigin(context, `http://127.0.0.1:${port}`);
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/start`, { waitUntil: "networkidle" });
      expect(landed).toContain("first=a");
      expect(landed).toContain("hop=1");
    } finally {
      await browser.close();
      await new Promise<void>((done) => target.close(() => done()));
    }
  }, 60_000);
});
