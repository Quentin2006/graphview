// Server-side notify webhook: needs-you (notifyUser) and node-done POSTs, exercised end-to-end with the faux model.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../app.ts";
import { createEngine, type Engine } from "./engine.ts";
import { nodeModels } from "../testing/nodemodels.ts";
import { FileCredentialStore, writeNotifyWebhookUrl } from "./credentials.ts";
import { drainNotifyWebhooksForTests, sendNotifyWebhook } from "./run.ts";
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveRunState } from "../../shared/runstate.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(50);
  }
}

let dir: string;
let dataDir: string;
let configDir: string;
let engine: Engine | undefined;
let app: ReturnType<typeof createApp> | undefined;
let posts: { url: string; init?: RequestInit }[];

const agent = (directive: string): GraphNode => ({
  id: "a", title: "A", prompt: `DIRECTIVE: ${directive}`,
  input: { files: [] }, output: { files: ["src/a.ts"], summary: true },
});

beforeEach(async () => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-webhook-data-"));
  configDir = mkdtempSync(join(tmpdir(), "graphview-webhook-config-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  posts = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    posts.push({ url: String(input instanceof URL ? input.href : typeof input === "string" ? input : input.url), init });
    return new Response("ok", { status: 200 });
  }));
  // Presence of the stored URL enables webhooks; the engine reads it per fire from this same store file.
  await writeNotifyWebhookUrl(new FileCredentialStore(join(configDir, "credentials.json")), "https://ntf.sh/graphview-test-topic");

  dir = mkdtempSync(join(tmpdir(), "graphview-webhook-"));
  mkdirSync(join(dir, ".graph", "g"), { recursive: true });
  const graph: Graph = { name: "g", goal: "webhook demo", version: 1, nodes: [agent("ASK should I continue?; WRITE src/a.ts|ok; SUBMIT")], edges: [] };
  const { models, model } = nodeModels();
  writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ ...graph, defaultModel: `${model.provider}/${model.modelId}` }, null, 2));
  engine = await createEngine({ projectDir: dir, dataDir, models, onPropose: async () => ({ ok: true, text: "stub" }) });
  app = createApp({ projectDir: dir, engine, defaultModel: model });
});

afterEach(async () => {
  await engine?.close().catch(() => {});
  engine = undefined;
  app = undefined;
  vi.unstubAllGlobals();
  delete process.env.GRAPHVIEW_DATA_DIR;
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  rmSync(dataDir, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

const view = async (): Promise<LiveRunState | null> =>
  (await (await app!.request(`/api/graphs/g`)).json() as any).live as LiveRunState | null;

describe("sendNotifyWebhook", () => {
  it("posts with redirect:error and redacts secrets in the failure text", async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const stub = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen = { url: String(input instanceof URL ? input.href : typeof input === "string" ? input : input.url), init };
      return new Response("ok", { status: 200 });
    });
    await sendNotifyWebhook("https://ntf.sh/topic", {
      event: "node-failed", graph: "g", node: "a", status: "failed",
      text: "check failed with sk-live-secret-12345 in output", at: "2026-01-01T00:00:00.000Z",
    }, stub as typeof fetch);
    expect(seen?.url).toBe("https://ntf.sh/topic");
    expect(seen?.init?.redirect).toBe("error");
    const body = JSON.parse(String(seen?.init?.body));
    expect(body.text).toContain("[redacted]");
    expect(body.text).not.toContain("sk-live-secret-12345");
  });
});

describe("notify webhook", () => {
  it("needs-you park + notifyUser POSTs needs-you; answering and submitting POSTs node-done", async () => {
    expect((await app!.request(`/api/graphs/g/run`, { method: "POST" })).status).toBe(200);
    const parked = await until("question parked", async () => {
      const v = await view();
      const q = v?.inbox.find((i) => i.kind === "question" && !i.resolved);
      return q ?? null;
    });
    expect(parked.taskId).not.toBeNull();

    // The park itself is not a webhook event in v1; notifyUser (which adds the inbox notice) is.
    await drainNotifyWebhooksForTests();
    expect(posts).toHaveLength(0);

    expect(await engine!.run.notifyUser("g", "a", "Please decide now")).toMatchObject({ ok: true, node: "a" });
    await drainNotifyWebhooksForTests();
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe("https://ntf.sh/graphview-test-topic");
    expect(posts[0]!.init?.method).toBe("POST");
    expect((posts[0]!.init?.headers as Record<string, string>)["content-type"]).toBe("application/json");
    const needsYou = JSON.parse(String(posts[0]!.init?.body));
    expect(needsYou).toMatchObject({ event: "needs-you", graph: "g", node: "a", kind: "agent", text: "Please decide now" });
    expect(typeof needsYou.at).toBe("string");
    expect(needsYou.status).toBeTruthy();

    expect(await engine!.run.answerQuestion("g", "a", parked.taskId!, "yes")).toBe(true);
    const done = await until("run to finish", async () => {
      const v = await view();
      return v && v.nodes.a?.status === "done" ? v : null;
    });
    expect(done.nodes.a.status).toBe("done");
    await drainNotifyWebhooksForTests();
    const donePosts = posts.filter((p) => JSON.parse(String(p.init?.body)).event === "node-done");
    expect(donePosts).toHaveLength(1);
    const donePayload = JSON.parse(String(donePosts[0]!.init?.body));
    expect(donePayload).toMatchObject({ event: "node-done", graph: "g", node: "a", kind: "agent", status: "done" });
    expect(donePayload).not.toHaveProperty("text");
  }, 120_000);
});
