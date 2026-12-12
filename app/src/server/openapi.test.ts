import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";

interface OpenApiDocument {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
  "x-graphview-registered-routes": string[];
}

describe("v1 OpenAPI contract", () => {
  it("serves the checked-in spec verbatim", async () => {
    const dir = mkdtempSync(join(tmpdir(), "graphview-openapi-"));
    try {
      const app = createApp({ projectDir: dir });
      const response = await app.request("/api/v1/openapi.json");
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("documents every registered v1 route and no legacy route", () => {
    const dir = mkdtempSync(join(tmpdir(), "graphview-openapi-"));
    try {
      const app = createApp({ projectDir: dir });
      const doc = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8")) as OpenApiDocument;
      const registered = app.routes.filter((route) => route.path.startsWith("/api/v1/") && route.path !== "/api/v1/*").map((route) => {
        const method = route.path === "/api/v1/projects/*" ? "ALL" : route.method;
        return `${method} ${route.path}`;
      });
      expect(doc.openapi).toBe("3.1.0");
      expect([...new Set(registered)].sort()).toEqual([...doc["x-graphview-registered-routes"]].sort());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
