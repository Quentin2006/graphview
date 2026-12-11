// Browser verify helpers and the capture run, with a fake driver; one real-browser smoke test that skips without
// a Chromium.
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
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
  requestAllowed, resolveTarget, runBrowserVerify, sweepBrowserProfiles, verifyPathProblem,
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
  const sockets: Handler[] = [];
  const ctx = {
    route: async (_url: unknown, h: Handler) => { routes.push(h); },
    routeWebSocket: async (_url: unknown, h: Handler) => { sockets.push(h); },
  } as unknown as Pick<BrowserContext, "route" | "routeWebSocket">;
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
      return { screenshot: PNG, deterministic: { consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: 0 } };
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
    for (const port of [0, 1.5, 70000]) await expect(resolveTarget(port, { kind: "container", lane: "lane-1" }, "/", inspect)).rejects.toThrow(/port/);
    await expect(resolveTarget(3000, { kind: "container", lane: "lane-1" }, "//evil/", inspect)).rejects.toThrow(/host/);
    expect(inspected).toBe(false);
  });
});

describe("assembleVerdict", () => {
  const base = { deterministic: { consoleErrors: [], pageErrors: [], failedRequests: [], blockedRequests: 0 } };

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
  it("continues the target origin and aborts everything else, counting blocks", async () => {
    const { ctx, routes, sockets } = fakeContext();
    const lock = await lockOrigin(ctx, "http://127.0.0.1:3000");
    const calls: string[] = [];
    const route = (url: string) => ({
      request: () => ({ url: () => url }),
      continue: async () => { calls.push(`continue ${url}`); },
      abort: async (code?: string) => { calls.push(`abort ${url} ${code}`); },
    });
    await routes[0]!(route("http://127.0.0.1:3000/app.js") as never);
    await routes[0]!(route("http://127.0.0.1:3001/other") as never);
    await routes[0]!(route("http://169.254.169.254/latest") as never);
    expect(calls).toEqual([
      "continue http://127.0.0.1:3000/app.js",
      "abort http://127.0.0.1:3001/other blockedbyclient",
      "abort http://169.254.169.254/latest blockedbyclient",
    ]);
    const ws = (url: string) => ({
      url: () => url,
      connectToServer: () => { calls.push(`connect ${url}`); },
      close: async () => { calls.push(`close ${url}`); },
    });
    await sockets[0]!(ws("ws://127.0.0.1:3000/socket") as never);
    await sockets[0]!(ws("ws://127.0.0.1:3001/socket") as never);
    expect(calls.slice(3)).toEqual(["connect ws://127.0.0.1:3000/socket", "close ws://127.0.0.1:3001/socket"]);
    expect(lock.blockedRequests()).toBe(3);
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

  it("sweeps leftover profiles at startup, keeping evidence", async () => {
    const graphs = join(projectDataDir(dir), "graphs", "graph-a");
    for (const name of ["browser-profile-a", "browser-profile-b", "evidence"]) mkdirSync(join(graphs, name), { recursive: true });
    expect((await sweepBrowserProfiles(dir, "graph-a")).sort()).toEqual(["browser-profile-a", "browser-profile-b"]);
    expect(readdirSync(graphs)).toEqual(["evidence"]);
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
});
