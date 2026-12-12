import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp, type GraphviewApp } from "./app.ts";
import { projectId } from "./engine/paths.ts";

interface Spec {
  openapi: string;
  info: { title?: string };
  paths: Record<string, Record<string, unknown>>;
}

const spec = JSON.parse(readFileSync(new URL("../../openapi.json", import.meta.url), "utf8")) as Spec;
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

/** Hono's ":name" becomes OpenAPI's "{name}"; the trailing wildcard is the file-path parameter. */
const template = (path: string) => path.replace(/:([A-Za-z0-9_]+)/g, "{$1}").replace(/\/\*$/, "/{path}");

/** /api mounts that are server-level, not part of the project router forwarded under /api/v1/projects/:pid. */
const NOT_PROJECT = [
  /^\/api\/projects(?:\/|$)/, /^\/api\/fs\//, /^\/api\/podman\//, /^\/api\/omarchy\//, /^\/api\/push\//, /^\/api\/global\//,
];

/**
 * Every v1 route the server actually serves, as "METHOD /path". The project router is mounted twice
 * (legacy /api for the default project, /api/v1/projects/:pid for v1), so the v1 surface is the
 * legacy project routes re-prefixed, plus the server-level v1 routes.
 */
function servedRoutes(app: GraphviewApp): Set<string> {
  const routes = new Set<string>();
  // Nothing under /api/v1/projects reaches the project router without this forwarder, so the
  // re-prefixed legacy routes only count while it is mounted. Removing it must fail the drift test.
  const projectForwarder = app.routes.some((route) => route.method === "ALL" && route.path === "/api/v1/projects/:pid/*");
  for (const route of app.routes) {
    if (route.method === "ALL") continue; // middleware, the SPA fallback and the project forwarders
    // Every explicit v1 route (health, openapi.json, and any future v1-only route) is enumerated as is.
    if (route.path.startsWith("/api/v1/")) { routes.add(`${route.method} ${template(route.path)}`); continue; }
    if (!route.path.startsWith("/api/")) continue;
    if (NOT_PROJECT.some((re) => re.test(route.path))) continue;
    if (!projectForwarder) continue;
    routes.add(`${route.method} /api/v1/projects/{projectId}${template(route.path.slice("/api".length))}`);
  }
  return routes;
}

function documentedRoutes(): Set<string> {
  const routes = new Set<string>();
  for (const [path, item] of Object.entries(spec.paths))
    for (const method of Object.keys(item))
      if (METHODS.includes(method)) routes.add(`${method.toUpperCase()} ${path}`);
  return routes;
}

interface JsonSchema {
  $ref?: string;
  type?: string;
  required?: string[];
  properties?: Record<string, JsonSchema>;
}

/** A local $ref inlined, or the schema itself. */
function resolveSchema(schema: JsonSchema | undefined): JsonSchema {
  if (!schema?.$ref) return schema ?? {};
  let target: unknown = spec;
  for (const part of schema.$ref.slice(2).split("/")) target = (target as Record<string, unknown> | undefined)?.[part];
  return (target ?? {}) as JsonSchema;
}

/** The served body must carry every documented required key and no undocumented top-level key. */
function expectDocumentedShape(path: string, method: string, body: unknown): void {
  const operation = (spec.paths[path]?.[method] ?? {}) as {
    responses?: Record<string, { content?: Record<string, { schema?: JsonSchema }> }>;
  };
  const schema = resolveSchema(operation.responses?.["200"]?.content?.["application/json"]?.schema);
  expect(schema.type, `${path} documents an object response`).toBe("object");
  expect(body, `${path} returns an object`).toBeTypeOf("object");
  const actual = body as Record<string, unknown>;
  for (const key of schema.required ?? []) expect(actual, `${path}: documented key ${key} is missing`).toHaveProperty(key);
  for (const key of Object.keys(actual)) expect(Object.keys(schema.properties ?? {}), `${path}: ${key} is not documented`).toContain(key);
}

function danglingRefs(): string[] {
  const refs: string[] = [];
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) { value.forEach(walk); return; }
    if (value === null || typeof value !== "object") return;
    for (const [key, entry] of Object.entries(value)) {
      if (key === "$ref" && typeof entry === "string") refs.push(entry);
      else walk(entry);
    }
  };
  walk(spec);
  const dangling: string[] = [];
  for (const ref of refs) {
    if (!ref.startsWith("#/")) { dangling.push(ref); continue; }
    let target: unknown = spec;
    for (const part of ref.slice(2).split("/")) target = (target as Record<string, unknown> | undefined)?.[part];
    if (target === undefined) dangling.push(ref);
  }
  return dangling;
}

describe("OpenAPI document", () => {
  let app: GraphviewApp;
  let projectDir: string;
  const savedDataDir = process.env.GRAPHVIEW_DATA_DIR;

  beforeAll(() => {
    process.env.GRAPHVIEW_DATA_DIR = mkdtempSync(join(tmpdir(), "graphview-openapi-data-"));
    projectDir = mkdtempSync(join(tmpdir(), "graphview-openapi-"));
    app = createApp({ projectDir });
  });
  afterAll(() => {
    if (savedDataDir === undefined) delete process.env.GRAPHVIEW_DATA_DIR;
    else process.env.GRAPHVIEW_DATA_DIR = savedDataDir;
  });

  it("documents exactly the v1 routes the server serves", () => {
    const served = servedRoutes(app);
    const documented = documentedRoutes();
    expect(served.size).toBeGreaterThan(60); // the project router plus the server routes; guards an empty comparison
    expect([...served].filter((route) => !documented.has(route)), "served but undocumented").toEqual([]);
    expect([...documented].filter((route) => !served.has(route)), "documented but not served").toEqual([]);
  });

  it("documents the response keys of representative routes", async () => {
    const health = await (await app.request("/api/v1/health")).json();
    expectDocumentedShape("/api/v1/health", "get", health);
    const library = await (await app.request(`/api/v1/projects/${projectId(projectDir)}/library`)).json();
    expectDocumentedShape("/api/v1/projects/{projectId}/library", "get", library);
  });

  it("is an OpenAPI 3.1 document whose local references all resolve", () => {
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.title).toBeTruthy();
    expect(danglingRefs()).toEqual([]);
  });

  it("is served verbatim at /api/v1/openapi.json", async () => {
    const res = await app.request("/api/v1/openapi.json");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(spec);
  });
});
