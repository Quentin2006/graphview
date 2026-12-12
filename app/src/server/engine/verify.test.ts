// Browser verify helpers and the capture run, with a fake driver; one real-browser smoke test that skips without
// a Chromium.
import { createServer, request as httpRequest } from "node:http";
import { connect as netConnect, createServer as createTcpServer, type Socket } from "node:net";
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
  assembleVerdict, BASE_LAUNCH_ARGS, BrowserUnavailableError, findChromium, lockOrigin, normalizeVerifyPath,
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
function fakeContext() {
  const routes: Handler[] = [];
  const ctx = {
    route: async (_url: unknown, h: Handler) => { routes.push(h); },
  } as unknown as Pick<BrowserContext, "route">;
  return { ctx, routes };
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
  const listen = async (server: import("node:net").Server | import("node:http").Server) => {
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    return (server.address() as AddressInfo).port;
  };
  const close = (server: import("node:net").Server | import("node:http").Server) =>
    new Promise<void>((done) => server.close(() => done()));

  const requestThrough = (proxyUrl: string, url: string, headers: Record<string, string> = { "sec-fetch-mode": "no-cors" }) =>
    new Promise<{ status: number; body: string }>((done, fail) => {
      const proxy = new URL(proxyUrl);
      const req = httpRequest({ hostname: proxy.hostname, port: proxy.port, path: url, method: "GET", headers }, (res) => {
        let body = "";
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => done({ status: res.statusCode ?? 0, body }));
      });
      req.on("error", fail);
      req.end();
    });

  it("forwards the target origin and refuses everything else, counting blocks", async () => {
    const hits: string[] = [];
    const target = createServer((req, res) => { hits.push(req.url ?? ""); res.setHeader("content-type", "text/plain"); res.end(`ok ${req.url}`); });
    const port = await listen(target);
    const lock = await lockOrigin(`http://127.0.0.1:${port}`);
    try {
      expect(await requestThrough(lock.proxyUrl, `http://127.0.0.1:${port}/app.js`)).toEqual({ status: 200, body: "ok /app.js" });
      expect((await requestThrough(lock.proxyUrl, "http://127.0.0.1:3001/other")).status).toBe(204);
      expect(hits).toEqual(["/app.js"]);
      expect(lock.blockedRequests()).toBe(1);
      expect([...lock.blockedUrls()]).toEqual(["http://127.0.0.1:3001/other"]);
    } finally {
      await lock.close();
      await close(target);
    }
  });

  it("answers a refused navigation with a small page and records it", async () => {
    const lock = await lockOrigin("http://127.0.0.1:3000");
    try {
      const out = await requestThrough(lock.proxyUrl, "http://169.254.169.254/latest/meta-data", { "sec-fetch-mode": "navigate" });
      expect(out.status).toBe(200);
      expect(out.body).toMatch(/blocked/i);
      expect([...lock.blockedNavigations()]).toEqual(["http://169.254.169.254/latest/meta-data"]);
      expect(lock.blockedRequests()).toBe(1);
    } finally {
      await lock.close();
    }
  });

  it("tunnels CONNECT only to the target origin", async () => {
    const echo = createTcpServer((socket) => { socket.on("error", () => {}); socket.pipe(socket); });
    const echoPort = await listen(echo);
    const lock = await lockOrigin(`http://127.0.0.1:${echoPort}`);
    try {
      const tunnel = (authority: string) => new Promise<{ status: string; socket: Socket }>((done, fail) => {
        const proxy = new URL(lock.proxyUrl);
        const socket = netConnect(Number(proxy.port), proxy.hostname);
        socket.on("error", fail);
        socket.on("connect", () => socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`));
        socket.once("data", (chunk) => done({ status: chunk.toString().split("\r\n")[0]!, socket }));
      });
      const allowed = await tunnel(`127.0.0.1:${echoPort}`);
      expect(allowed.status).toContain("200");
      const echoed = await new Promise<string>((done) => { allowed.socket.once("data", (chunk) => done(chunk.toString())); allowed.socket.write("ping"); });
      expect(echoed).toBe("ping");
      allowed.socket.destroy();
      const denied = await tunnel("127.0.0.1:1");
      expect(denied.status).toContain("403");
      denied.socket.destroy();
      // A refused CONNECT (an https redirect hop only shows up here) is a counted, classified block.
      expect(lock.blockedRequests()).toBe(1);
      expect([...lock.blockedNavigations()]).toEqual(["https://127.0.0.1:1/"]);
    } finally {
      await lock.close();
      await close(echo);
    }
  });

  it("survives a client reset while a CONNECT is refused", async () => {
    const lock = await lockOrigin("http://127.0.0.1:3000");
    const uncaught: Error[] = [];
    const onUncaught = (error: Error) => { uncaught.push(error); };
    process.on("uncaughtException", onUncaught);
    try {
      const proxy = new URL(lock.proxyUrl);
      const socket = netConnect(Number(proxy.port), proxy.hostname);
      socket.on("error", () => {});
      await new Promise<void>((ready) => socket.once("connect", ready));
      socket.write("CONNECT 127.0.0.1:1 HTTP/1.1\r\nHost: 127.0.0.1:1\r\n\r\n");
      await new Promise<void>((done) => socket.once("data", () => done()));
      socket.resetAndDestroy();
      await new Promise((done) => setTimeout(done, 50));
      expect(uncaught).toEqual([]);
      // The proxy is still serving other requests.
      expect((await requestThrough(lock.proxyUrl, "http://127.0.0.1:3001/other")).status).toBe(204);
    } finally {
      process.off("uncaughtException", onUncaught);
      await lock.close();
    }
  });

  it("drops the upstream request when the client resets", async () => {
    let upstreamClosed: () => void = () => {};
    const gone = new Promise<void>((done) => { upstreamClosed = done; });
    const target = createServer((req) => { req.socket.once("close", upstreamClosed); });
    const port = await listen(target);
    const lock = await lockOrigin(`http://127.0.0.1:${port}`);
    try {
      const proxy = new URL(lock.proxyUrl);
      const req = httpRequest({ hostname: proxy.hostname, port: proxy.port, path: `http://127.0.0.1:${port}/slow`, headers: { "sec-fetch-mode": "no-cors" } });
      req.on("error", () => {});
      req.end();
      await new Promise((done) => setTimeout(done, 50));
      req.destroy();
      await Promise.race([gone, new Promise((_, fail) => setTimeout(() => fail(new Error("the upstream request stayed open")), 1000))]);
    } finally {
      await lock.close();
      target.closeAllConnections();
      await close(target);
    }
  });

  it("attaches a route layer that answers off-origin loads quietly", async () => {
    const { ctx, routes } = fakeContext();
    const lock = await lockOrigin("http://127.0.0.1:3000");
    try {
      await lock.attach(ctx);
      const calls: string[] = [];
      const route = (url: string, navigation = false) => ({
        request: () => ({ url: () => url, isNavigationRequest: () => navigation }),
        continue: async () => { calls.push(`continue ${url}`); },
        fulfill: async (o: { status?: number }) => { calls.push(`fulfilled ${url} ${o.status}`); },
      });
      await routes[0]!(route("http://127.0.0.1:3000/app.js") as never);
      await routes[0]!(route("https://cdn.example/x.css") as never);
      await routes[0]!(route("http://127.0.0.1:3001/redirect", true) as never);
      expect(calls).toEqual([
        "continue http://127.0.0.1:3000/app.js",
        "fulfilled https://cdn.example/x.css 204",
        "fulfilled http://127.0.0.1:3001/redirect 200",
      ]);
      expect([...lock.blockedNavigations()]).toEqual(["http://127.0.0.1:3001/redirect"]);
      expect(lock.blockedRequests()).toBe(2);
    } finally {
      await lock.close();
    }
  });

  it("lets the browser follow an on-origin redirect while checking every hop", async () => {
    const hits: string[] = [];
    const target = createServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/a") { res.statusCode = 302; res.setHeader("location", "/b"); res.end(); return; }
      res.setHeader("content-type", "text/plain");
      res.end("done");
    });
    const port = await listen(target);
    const lock = await lockOrigin(`http://127.0.0.1:${port}`);
    try {
      const out = await requestThrough(lock.proxyUrl, `http://127.0.0.1:${port}/a`);
      expect(out).toEqual({ status: 302, body: "" });
      // The proxy does not replay the redirect: the browser asks for /b itself, so it is checked too.
      expect(await requestThrough(lock.proxyUrl, `http://127.0.0.1:${port}/b`)).toEqual({ status: 200, body: "done" });
      expect(hits).toEqual(["/a", "/b"]);
      expect(lock.blockedRequests()).toBe(0);
    } finally {
      await lock.close();
      await close(target);
    }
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

  // The finding this guards: a route handler only sees the first URL of a redirect chain, so a 302 from the
  // allowed origin to a second origin used to be followed. With the filtering proxy, the second origin is never
  // contacted, and the refusal is a clean verdict reason rather than an ERR_ABORTED call log.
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
      expect(out.errorKind).toBeUndefined();
      const reasons = out.verdict.reasons.join("\n");
      expect(reasons).not.toMatch(/\u001b\[/);
      expect(reasons).not.toMatch(/net::ERR_ABORTED/);
      expect(reasons).toMatch(new RegExp(`tried to navigate to http://127\\.0\\.0\\.1:${elsewherePort}/landed`));
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
      await new Promise<void>((done) => elsewhere.close(() => done()));
    }
  }, 60_000);

  // The finding this guards: an https redirect hop never reaches the route layer, so only the CONNECT refusal
  // can record it. It must count as a blocked navigation with a clean reason, not a raw net:: tunnel error.
  it.skipIf(!realChromium)("records an https redirect hop refused at CONNECT as a blocked navigation", async () => {
    const hits: string[] = [];
    const elsewhere = createTcpServer((socket) => { hits.push("connected"); socket.on("error", () => {}); socket.destroy(); });
    await new Promise<void>((ready) => elsewhere.listen(0, "127.0.0.1", ready));
    const elsewherePort = (elsewhere.address() as AddressInfo).port;
    const target = createServer((req, res) => {
      if ((req.url ?? "").startsWith("/redirect")) {
        res.statusCode = 302;
        res.setHeader("location", `https://127.0.0.1:${elsewherePort}/landed`);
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
      expect(out.deterministic.blockedRequests).toBeGreaterThanOrEqual(1);
      expect(out.verdict.verdict).toBe("fail");
      expect(out.errorKind).toBeUndefined();
      const reasons = out.verdict.reasons.join("\n");
      expect(reasons).not.toMatch(/net::ERR_/);
      expect(reasons).toMatch(new RegExp(`tried to navigate to https://127\\.0\\.0\\.1:${elsewherePort}/`));
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
      await new Promise<void>((done) => elsewhere.close(() => done()));
    }
  }, 60_000);

  // The finding this guards: replaying the redirect in Node fulfilled the final response at the original URL, so
  // the page's base URL and title stayed at the requested path. The browser now performs the redirect.
  it.skipIf(!realChromium)("follows an on-origin redirect so relative URLs and the title use the final URL", async () => {
    const hits: string[] = [];
    const target = createServer((req, res) => {
      const url = req.url ?? "";
      hits.push(url);
      if (url === "/") { res.statusCode = 302; res.setHeader("location", "/app/"); res.end(); return; }
      if (url === "/app/") {
        res.setHeader("content-type", "text/html");
        res.end("<title></title><img src=\"logo.png\"><script>document.title = location.pathname</script>");
        return;
      }
      res.setHeader("content-type", "image/png");
      res.end(PNG);
    });
    await new Promise<void>((ready) => target.listen(0, "127.0.0.1", ready));
    const port = (target.address() as AddressInfo).port;
    try {
      const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port } });
      expect(out.finalUrl).toBe(`http://127.0.0.1:${port}/app/`);
      expect(out.deterministic.title).toBe("/app/");
      expect(hits).toContain("/app/logo.png");
      expect(out.verdict.verdict).toBe("pass");
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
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

  it.skipIf(!realChromium)("an off-origin https CDN reference does not fail the verdict", async () => {
    const target = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end('<html><head><link rel="stylesheet" href="https://127.0.0.1:45999/x.css"></head><body>hello</body></html>');
    });
    await new Promise<void>((ready) => target.listen(0, "127.0.0.1", ready));
    const port = (target.address() as AddressInfo).port;
    try {
      const out = await runBrowserVerify({ projectDir: dir, graph: "graph-a", scope: { kind: "host" }, spec: { port, expectText: "hello" } });
      expect(out.deterministic.consoleErrors).toEqual([]);
      expect(out.deterministic.blockedRequests).toBe(1);
      expect(out.verdict).toEqual({ verdict: "pass", reasons: [] });
    } finally {
      await new Promise<void>((done) => target.close(() => done()));
    }
  }, 60_000);

  // The browser owns the redirect chain and its cookie jar, so a cookie a hop sets reaches the next hop.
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
    const lock = await lockOrigin(`http://127.0.0.1:${port}`);
    const browser = await chromium.launch({ executablePath: findChromium() ?? chromium.executablePath(), headless: true, args: [...BASE_LAUNCH_ARGS] });
    try {
      const context = await browser.newContext({ proxy: { server: lock.proxyUrl, bypass: "<-loopback>" } });
      await context.addCookies([{ name: "first", value: "a", domain: "127.0.0.1", path: "/" }]);
      await lock.attach(context);
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${port}/start`, { waitUntil: "networkidle" });
      expect(landed).toContain("first=a");
      expect(landed).toContain("hop=1");
    } finally {
      await browser.close();
      await lock.close();
      await new Promise<void>((done) => target.close(() => done()));
    }
  }, 60_000);
});
