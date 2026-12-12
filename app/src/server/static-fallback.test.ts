import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let projectDir: string;
let staticDir: string;
let app: ReturnType<typeof createApp>;

beforeEach(() => {
  projectDir = tmp("graphview-static-project-");
  staticDir = tmp("graphview-static-dist-");
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>spa</title>\n", "utf8");
  writeFileSync(join(staticDir, "app.js"), "console.log('spa');\n", "utf8");
  // A file under api/ must never be served for an unmatched /api route.
  mkdirSync(join(staticDir, "api"), { recursive: true });
  writeFileSync(join(staticDir, "api", "definitely-not-a-route"), "not json\n", "utf8");
  app = createApp({ projectDir, staticDir });
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(staticDir, { recursive: true, force: true });
});

describe("production SPA fallback", () => {
  it("answers unknown GET /api/* with a 404 JSON error, not index.html", async () => {
    const res = await app.request("/api/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
    await expect(res.json()).resolves.toEqual({ errors: ["not found"] });
  });

  it("answers unknown HEAD /api/* with 404, not index.html", async () => {
    const res = await app.request("/api/definitely-not-a-route", { method: "HEAD" });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).not.toContain("text/html");
  });

  it("still serves matched API routes as JSON", async () => {
    const res = await app.request("/api/projects");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(Array.isArray(await res.json())).toBe(true);
  });

  it("refuses framing of every app page and asset", async () => {
    for (const path of ["/", "/some/client/route", "/app.js"]) {
      const res = await app.request(path);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-frame-options")).toBe("DENY");
      expect(res.headers.get("content-security-policy")).toBe("frame-ancestors 'none'");
    }
  });

  it("answers a missing static asset with 404, not index.html", async () => {
    for (const path of ["/assets/index-OLDHASH.js", "/missing.js", "/assets/also-missing"]) {
      const res = await app.request(path);
      expect(res.status).toBe(404);
      expect(res.headers.get("content-type")).not.toContain("text/html");
    }
  });

  it("still serves index.html for client routes and real static files", async () => {
    const route = await app.request("/p/project/g/graph/n/node?tab=chat");
    expect(route.status).toBe(200);
    expect(route.headers.get("content-type")).toContain("text/html");
    expect(await route.text()).toContain("<title>spa</title>");

    const otherRoute = await app.request("/some/client/route");
    expect(otherRoute.status).toBe(200);
    expect(otherRoute.headers.get("content-type")).toContain("text/html");

    const asset = await app.request("/app.js");
    expect(asset.status).toBe(200);
    expect(await asset.text()).toContain("console.log('spa')");
  });
});
