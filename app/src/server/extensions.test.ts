import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ExtensionStore, type ExtensionStoreOptions } from "./extensions.ts";
import { createExtensionsApi } from "./extensions-api.ts";
import { Hono } from "hono";

let root: string, project: string, trust: string, globalDir: string;
const fixture = fileURLToPath(new URL("./__fixtures__/extensions", import.meta.url));
const manifest = (id = "sample", extra: Record<string, unknown> = {}) => JSON.stringify({ apiVersion: 1, id, version: "1.0.0", kinds: [{ name: "lint", base: "agent" }], ...extra });
const store = (options: ExtensionStoreOptions = {}) => new ExtensionStore({ builtinDir: null, globalDir, trustPath: () => trust, ...options });
const api = (s: ExtensionStore, enabled = true) => new Hono().route("/api", createExtensionsApi(s, project, () => enabled));
const put = (app: Hono, id: string, body: unknown) => app.request(`/api/extensions/${id}/trust`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const projectExt = (id = "sample", extra: Record<string, unknown> = {}) => {
  const dir = join(project, ".graph", "extensions", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "extension.json"), manifest(id, extra));
  return dir;
};
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "graphview-extensions-"));
  project = join(root, "project"); trust = join(root, "data", "trust.json"); globalDir = join(root, "global");
  mkdirSync(project, { recursive: true });
});
afterEach(() => { rmSync(root, { recursive: true, force: true }); delete process.env.GRAPHVIEW_BUILTIN_EXTENSIONS_DIR; });

describe("ExtensionStore", () => {
  it("discovers project extensions disabled and enables only the matching digest", async () => {
    projectExt();
    const s = store();
    const [entry] = await s.list(project);
    expect(entry).toMatchObject({ scope: "project", enabled: false, manifest: { id: "sample" } });
    await s.setProjectTrust(project, "sample", entry!.digest, true);
    expect(await s.list(project)).toMatchObject([{ enabled: true, digest: entry!.digest }]);
    writeFileSync(join(project, ".graph", "extensions", "sample", "extension.json"), manifest() + " ");
    expect(await s.list(project)).toMatchObject([{ enabled: false }]);
  });

  it("pins the whole extension directory, so an edited tool script drops trust", async () => {
    const dir = projectExt();
    writeFileSync(join(dir, "tool.sh"), "#!/bin/sh\necho v1\n");
    const s = store();
    const [entry] = await s.list(project);
    await s.setProjectTrust(project, "sample", entry!.digest, true);
    expect(await s.list(project)).toMatchObject([{ enabled: true }]);
    writeFileSync(join(dir, "tool.sh"), "#!/bin/sh\necho v2\n");
    const [changed] = await s.list(project);
    expect(changed!.digest).not.toBe(entry!.digest);
    expect(changed!.enabled).toBe(false);
  });

  it("pins symlinks by target, so repointing one drops trust", async () => {
    const dir = projectExt();
    writeFileSync(join(dir, "tool.sh"), "echo v1\n");
    symlinkSync("tool.sh", join(dir, "run.sh"));
    const s = store();
    const [entry] = await s.list(project);
    await s.setProjectTrust(project, "sample", entry!.digest, true);
    expect(await s.list(project)).toMatchObject([{ enabled: true }]);
    rmSync(join(dir, "run.sh"));
    symlinkSync("other.sh", join(dir, "run.sh"));
    const [changed] = await s.list(project);
    expect(changed!.digest).not.toBe(entry!.digest);
    expect(changed!.enabled).toBe(false);
  });

  it("rejects symlinks that escape the extension directory", async () => {
    const dir = projectExt();
    const outside = join(root, "outside.sh");
    writeFileSync(outside, "echo outside\n");
    symlinkSync(outside, join(dir, "escape.sh"));
    expect(await store().list(project)).toEqual([]);
  });

  it("keys the digest with / on every OS", async () => {
    const dir = projectExt();
    mkdirSync(join(dir, "nested"));
    writeFileSync(join(dir, "nested", "tool.sh"), "echo hi\n");
    const [entry] = await store().list(project);
    const hash = createHash("sha256");
    for (const rel of ["extension.json", "nested/tool.sh"].sort()) {
      const bytes = readFileSync(join(dir, rel));
      hash.update(`${rel}\0file\0${bytes.byteLength}\0`).update(bytes);
    }
    expect(entry!.digest).toBe(hash.digest("hex"));
  });

  it("ignores malformed manifests and symlinked extension folders", async () => {
    const base = join(project, ".graph", "extensions");
    mkdirSync(join(base, "bad"), { recursive: true }); writeFileSync(join(base, "bad", "extension.json"), "{}");
    const outside = join(root, "outside"); mkdirSync(outside); writeFileSync(join(outside, "extension.json"), manifest("linked"));
    symlinkSync(outside, join(base, "linked"));
    expect(await store().list(project)).toEqual([]);
  });

  it("reads the shipped sample fixture from the builtin root override", async () => {
    process.env.GRAPHVIEW_BUILTIN_EXTENSIONS_DIR = fixture;
    const listed = await new ExtensionStore({ globalDir, trustPath: () => trust }).list(project);
    expect(listed).toMatchObject([{ scope: "builtin", enabled: true, manifest: { id: "sample", title: "Sample Extension" } }]);
  });

  it("merges scopes with project over global over builtin", async () => {
    const builtinDir = join(root, "builtin"), globalExt = join(globalDir, "sample"), projectDir = projectExt();
    mkdirSync(join(builtinDir, "sample"), { recursive: true }); mkdirSync(globalExt, { recursive: true });
    writeFileSync(join(builtinDir, "sample", "extension.json"), manifest("sample", { version: "1.0.0" }));
    writeFileSync(join(globalExt, "extension.json"), manifest("sample", { version: "2.0.0" }));
    writeFileSync(join(projectDir, "extension.json"), manifest("sample", { version: "3.0.0" }));
    const s = store({ builtinDir });
    const version = async () => (await s.list(project)).map((e) => [e.scope, e.manifest.version]);
    expect(await version()).toEqual([["project", "3.0.0"]]);
    rmSync(projectDir, { recursive: true });
    expect(await version()).toEqual([["global", "2.0.0"]]);
    rmSync(globalExt, { recursive: true });
    expect(await version()).toEqual([["builtin", "1.0.0"]]);
  });

  it("serializes concurrent trust writes instead of losing one", async () => {
    projectExt("alpha"); projectExt("beta");
    const s = store();
    const listed = await s.list(project);
    await Promise.all(listed.map((e) => s.setProjectTrust(project, e.manifest.id, e.digest, true)));
    expect(JSON.parse(readFileSync(trust, "utf8")).extensions).toHaveLength(2);
    expect((await s.list(project)).every((e) => e.enabled)).toBe(true);
  });
});

describe("extensions API", () => {
  it("serves discovery read-only and pins explicit trust to a digest", async () => {
    projectExt();
    const s = store();
    const app = api(s);
    const listed = await app.request("/api/extensions");
    const body = await listed.json() as { extensions: Array<{ digest: string }> };
    expect(listed.status).toBe(200);
    expect((await put(app, "sample", { digest: body.extensions[0]!.digest, enabled: true })).status).toBe(200);
    expect((await app.request("/api/extensions")).status).toBe(200);
    expect(await s.list(project)).toMatchObject([{ enabled: true }]);
  });

  it("refuses trust by path alone, a stale digest, unknown ids and malformed bodies", async () => {
    const dir = projectExt();
    mkdirSync(join(globalDir, "global-only"), { recursive: true }); writeFileSync(join(globalDir, "global-only", "extension.json"), manifest("global-only"));
    const app = api(store());
    const [entry] = await store().list(project);
    for (const [id, body] of [
      ["global-only", { digest: entry!.digest, enabled: true }], // global-scope id is not project-trusted
      ["missing", { digest: entry!.digest, enabled: true }],
      ["sample", { digest: "a".repeat(64), enabled: true }], // wrong digest
      ["sample", { digest: entry!.digest }],
      ["sample", { digest: "not-hex", enabled: true }],
      ["../escape", { digest: entry!.digest, enabled: true }],
    ] as const) {
      const res = await put(app, id, body);
      expect([404, 409, 400], `${id} ${JSON.stringify(body)}`).toContain(res.status);
    }
    expect((await put(app, "sample", { digest: "a".repeat(64), enabled: true })).status).toBe(409);
    expect((await put(app, "missing", { digest: entry!.digest, enabled: true })).status).toBe(404);
    expect(existsSync(trust)).toBe(false);
    writeFileSync(join(dir, "tool.sh"), "echo hi\n");
    expect((await put(app, "sample", { digest: entry!.digest, enabled: true })).status).toBe(409); // the tree changed
    expect(existsSync(trust)).toBe(false);
    const bad = await app.request("/api/extensions/sample/trust", { method: "PUT", headers: { "content-type": "application/json" }, body: "not json" });
    expect(bad.status).toBe(400);
  });

  it("gates trust and reported enablement on the feature switch", async () => {
    projectExt();
    const s = store();
    const [entry] = await s.list(project);
    await s.setProjectTrust(project, "sample", entry!.digest, true);
    const app = api(s, false);
    const listed = await app.request("/api/extensions");
    expect(await listed.json()).toMatchObject({ enabled: false, extensions: [{ enabled: false }] });
    expect((await put(app, "sample", { digest: entry!.digest, enabled: false })).status).toBe(403);
    expect(await s.list(project)).toMatchObject([{ enabled: true }]); // nothing was written
  });

  it("maps a trust-file I/O failure to 500", async () => {
    projectExt();
    const s = store({ trustPath: () => join(project, ".graph", "extensions", "sample", "extension.json", "trust.json") }); // under a file: mkdir fails
    const [entry] = await s.list(project);
    const res = await put(api(s), "sample", { digest: entry!.digest, enabled: true });
    expect(res.status).toBe(500);
  });
});
