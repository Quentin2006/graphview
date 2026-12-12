import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "../testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelsStoreEntry } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileModelsStore, lastCheckedAt } from "./models-cache.ts";

let dir: string;
let path: string;
let store: FileModelsStore;

const entry = (id: string, checkedAt?: number): ModelsStoreEntry => ({
  models: [{
    id, name: id, api: "openai-completions", provider: "test", baseUrl: "https://example.test",
    reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 4096, maxTokens: 1024,
  }],
  ...(checkedAt === undefined ? {} : { checkedAt }),
  lastModified: 42,
  etag: '"etag"',
});

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-models-cache-"));
  path = join(dir, "config", "models-cache.json");
  store = new FileModelsStore(path);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("FileModelsStore", () => {
  it("round-trips entries on disk and preserves providers independently", async () => {
    const first = entry("first", 10);
    const second = entry("second", 20);
    await store.write("first", first);
    await store.write("second", second);
    const restarted = new FileModelsStore(path);
    expect(await restarted.read("first")).toEqual(first);
    expect(await restarted.read("second")).toEqual(second);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 1, providers: { first, second } });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "config")).mode & 0o777).toBe(0o700);
  });

  it("deletes only the requested provider", async () => {
    await store.write("first", entry("first"));
    await store.write("second", entry("second"));
    await store.delete("first");
    expect(await store.read("first")).toBeUndefined();
    expect(await store.read("second")).toEqual(entry("second"));
  });

  it("reads missing, corrupt, invalid-shape, and unreadable files as empty", async () => {
    expect(await store.read("first")).toBeUndefined();
    await store.write("first", entry("first"));
    writeFileSync(path, "{bad json");
    expect(await store.read("first")).toBeUndefined();
    writeFileSync(path, JSON.stringify({ version: 2, providers: { first: entry("first") } }));
    expect(await store.read("first")).toBeUndefined();
    expect(await new FileModelsStore(dir).read("first")).toBeUndefined();
  });

  it("strips secret-looking fields recursively from all stored models without mutating input", async () => {
    const model = {
      ...entry("first").models[0], apiKey: "secret1", key: "secret2", token: "secret3",
      access: "secret4", refresh: "secret5", authorization: "secret6", headers: { foo: "secret7" },
      nested: { APIKEY: "secret8", keep: "safe", deeper: [{ token: "secret9", value: 2 }] },
    };
    const secretEntry = { ...entry("first"), models: [model] } as ModelsStoreEntry;
    await store.write("first", secretEntry);
    const saved = await store.read("first");
    expect(saved?.models[0]).toMatchObject({ nested: { keep: "safe", deeper: [{ value: 2 }] } });
    for (let i = 1; i <= 9; i++) expect(readFileSync(path, "utf8")).not.toContain(`secret${i}`);
    expect(model.apiKey).toBe("secret1");

    // Existing files may contain secrets; rewriting another provider scrubs those too.
    writeFileSync(path, JSON.stringify({ version: 1, providers: { first: secretEntry } }));
    await store.write("second", entry("second"));
    expect(readFileSync(path, "utf8")).not.toContain("secret");
  });

  it("removes credential aliases from the entire cache entry", async () => {
    const value = { ...entry("first"), access_token: "secret-top", models: [{ ...entry("first").models[0], "api-key": "secret-key", nested: { client_secret: "secret-client", refreshToken: "secret-refresh" } }] } as unknown as ModelsStoreEntry;
    await store.write("first", value);
    expect(readFileSync(path, "utf8")).not.toContain("secret-");
  });

  it("serializes concurrent updates across separate instances", async () => {
    await Promise.all(Array.from({ length: 8 }, (_, i) =>
      new FileModelsStore(path).write(`provider-${i}`, entry(`model-${i}`))));
    for (let i = 0; i < 8; i++) expect(await store.read(`provider-${i}`)).toEqual(entry(`model-${i}`));
  });

  it("supports provider ids that are object prototype property names", async () => {
    await store.write("__proto__", entry("special"));
    expect(await store.read("__proto__")).toEqual(entry("special"));
    expect(await store.read("toString")).toBeUndefined();
    await store.delete("__proto__");
    expect(await store.read("__proto__")).toBeUndefined();
  });

  it("returns the newest checkedAt among selected providers", async () => {
    await store.write("first", entry("first", 10));
    await store.write("second", entry("second", 20));
    await store.write("third", entry("third"));
    expect(await lastCheckedAt(store, ["first", "missing", "second", "third"])).toBe(20);
    expect(await lastCheckedAt(store, ["first", "third"])).toBe(10);
    expect(await lastCheckedAt(store, ["missing", "third"])).toBeUndefined();
    expect(await lastCheckedAt(store, [])).toBeUndefined();
  });
});
