import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExtensionStore } from "./extensions.ts";
import { createExtensionsApi } from "./extensions-api.ts";
import { Hono } from "hono";

let root: string, project: string, trust: string;
const manifest = (id = "sample") => JSON.stringify({ apiVersion: 1, id, version: "1.0.0", kinds: [{ name: "lint", base: "agent" }] });
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "graphview-extensions-"));
  project = join(root, "project"); trust = join(root, "data", "trust.json");
  mkdirSync(project, { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("ExtensionStore", () => {
  it("discovers project extensions disabled and enables only the matching digest", async () => {
    const dir = join(project, ".graph", "extensions", "sample");
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "extension.json"), manifest());
    const store = new ExtensionStore({ builtinDir: null, globalDir: join(root, "global"), trustPath: () => trust });
    const [entry] = await store.list(project);
    expect(entry).toMatchObject({ scope: "project", enabled: false, manifest: { id: "sample" } });
    await store.setProjectTrust(project, "sample", entry!.digest, true);
    expect(await store.list(project)).toMatchObject([{ enabled: true, digest: entry!.digest }]);
    writeFileSync(join(dir, "extension.json"), manifest("sample") + " ");
    expect(await store.list(project)).toMatchObject([{ enabled: false }]);
  });

  it("ignores malformed manifests and symlinked extension folders", async () => {
    const base = join(project, ".graph", "extensions");
    mkdirSync(join(base, "bad"), { recursive: true }); writeFileSync(join(base, "bad", "extension.json"), "{}");
    const outside = join(root, "outside"); mkdirSync(outside); writeFileSync(join(outside, "extension.json"), manifest("linked"));
    symlinkSync(outside, join(base, "linked"));
    const store = new ExtensionStore({ builtinDir: null, globalDir: join(root, "global") });
    expect(await store.list(project)).toEqual([]);
  });

  it("serves discovery read-only and pins explicit trust to a digest", async () => {
    const dir = join(project, ".graph", "extensions", "sample");
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "extension.json"), manifest());
    const store = new ExtensionStore({ builtinDir: null, globalDir: join(root, "global"), trustPath: () => trust });
    const app = new Hono().route("/api", createExtensionsApi(store, project, () => true));
    const listed = await app.request("/api/extensions");
    const body = await listed.json() as { extensions: Array<{ digest: string }> };
    expect(listed.status).toBe(200);
    expect((await app.request("/api/extensions/sample/trust", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ digest: body.extensions[0]!.digest, enabled: true }) })).status).toBe(200);
    expect((await app.request("/api/extensions")).status).toBe(200);
    expect(await store.list(project)).toMatchObject([{ enabled: true }]);
  });
});
