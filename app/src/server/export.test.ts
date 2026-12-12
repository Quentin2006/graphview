import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cpSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { buildExportBundle, redactSecrets } from "./export.ts";
import { projectId } from "./engine/paths.ts";
import type { Graph } from "../shared/types.ts";

let app: ReturnType<typeof createApp>;
let dir: string;
let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "graphview-test-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  dir = mkdtempSync(join(tmpdir(), "graphview-test-"));
  cpSync(new URL("../../fixtures/recipe-app", import.meta.url), dir, { recursive: true });
});
afterEach(() => { delete process.env.GRAPHVIEW_DATA_DIR; });

const usage = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, costTotal: 0, byModel: {}, known: true };

/** Fake engine: one finished node (conversation 42), one waiting node with a conversation (43). */
function fakeEngine() {
  return {
    items: async (cid: number) => ({
      busy: false,
      items: cid === 42
        ? [
            { id: "e1", kind: "ai", text: "used sk-live-secret-123 here" },
            { id: "t1", kind: "tool", name: "shell", summary: "run", status: "done", tool: "shell", output: "token=planted-token-value", token: "planted-key-value" },
          ]
        : [{ id: "e9", kind: "user", text: "hello from spec" }],
    }),
    run: {
      runView: async () => ({
        status: "paused",
        nodes: {
          schema: { status: "done", conversationId: 42, summary: "designed it with sk-live-secret-123", outputFiles: ["schema.md"], attempt: 2, usage },
          spec: { status: "waiting", conversationId: null },
        },
        inbox: [],
      }),
      nodeConversation: async (_name: string, node: string) => (node === "spec" ? 43 : null),
    },
  } as any;
}

describe("GET /graphs/:name/export", () => {
  it("exports the redacted bundle under both route prefixes", async () => {
    app = createApp({ projectDir: dir, engine: fakeEngine() });
    for (const base of ["/api/graphs/recipe-app-v1", `/api/projects/${projectId(dir)}/graphs/recipe-app-v1`]) {
      const res = await app.request(`${base}/export`);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("application/json");
      expect(res.headers.get("content-disposition")).toBe('attachment; filename="recipe-app-v1-export.json"');
      const text = await res.text();
      const body = JSON.parse(text);
      expect(Number.isNaN(Date.parse(body.exportedAt))).toBe(false);
      expect(body.meta.redaction).toMatch(/Best-effort/);
      expect(body.graph.name).toBe("recipe-app-v1");
      expect(body.graph.nodes).toHaveLength(body.nodes.length);
      const schema = body.nodes.find((n: any) => n.id === "schema");
      expect(schema).toMatchObject({ title: "Design data schema", kind: "agent", status: "done", attempt: 2, outputFiles: ["schema.md"] });
      expect(schema.usage).toEqual(usage);
      expect(schema.transcript).toHaveLength(2);
      // Neither the sk- secret nor either planted token value survives; placeholders do.
      expect(text).not.toContain("sk-live-secret-123");
      expect(text).not.toContain("planted-token-value");
      expect(text).not.toContain("planted-key-value");
      expect(text).toContain("[redacted]");
      expect(schema.transcript[1].token).toBe("[redacted]");
      // Waiting node: transcript resolved via nodeConversation; untouched node: waiting, empty.
      expect(body.nodes.find((n: any) => n.id === "spec").transcript).toEqual([{ id: "e9", kind: "user", text: "hello from spec" }]);
      const fe = body.nodes.find((n: any) => n.id === "fe");
      expect(fe).toMatchObject({ status: "waiting", outputFiles: [] });
      expect(fe.transcript).toEqual([]);
    }
  });

  it("404s for an unknown graph and 400s for a bad name", async () => {
    app = createApp({ projectDir: dir, engine: fakeEngine() });
    const missing = await app.request("/api/graphs/nope/export");
    expect(missing.status).toBe(404);
    expect((await missing.json()).errors).toEqual(["no such graph"]);
    expect((await app.request("/api/graphs/..%2Fetc/export")).status).toBe(400);
  });

  it("works without an engine (waiting nodes, empty transcripts)", async () => {
    app = createApp({ projectDir: dir });
    const res = await app.request("/api/graphs/recipe-app-v1/export");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.nodes.every((n: any) => n.status === "waiting" && n.transcript.length === 0)).toBe(true);
  });
});

describe("redactSecrets", () => {
  it("redacts string values under plural/variant secret keys, keeps numeric/boolean counters", () => {
    expect(redactSecrets({
      tokens: "abc123secret", secrets: "s3cr3t-value", credentials: "cred-value", authKey: "auth-value",
      passwords: "pw-value-123", privateKey: "pk-value", apiSecret: "api-value",
    })).toEqual({
      tokens: "[redacted]", secrets: "[redacted]", credentials: "[redacted]", authKey: "[redacted]",
      passwords: "[redacted]", privateKey: "[redacted]", apiSecret: "[redacted]",
    });
    // Object/array values under a secret-named key go wholesale (plain leaves would survive patterns).
    expect(redactSecrets({ tokens: ["abc123secret"] })).toEqual({ tokens: "[redacted]" });
    expect(redactSecrets({ secret: { value: "plainsecret" } })).toEqual({ secret: "[redacted]" });
    // Counts are numbers, not secrets: numeric/boolean values under matching keys survive untouched.
    const counters = { totalTokens: 3, tokenCount: 42, inputTokens: 10, outputTokens: 5, secretRotated: false, monkey: "banana" };
    expect(redactSecrets(counters)).toEqual(counters);
  });

  it("redacts a PEM block including its base64 body", () => {
    const pem = "before\n-----BEGIN PRIVATE KEY-----\nABCsecretBODY123\n-----END PRIVATE KEY-----\nafter";
    const out = redactSecrets({ text: pem }) as { text: string };
    expect(out.text).not.toContain("ABCsecretBODY123");
    expect(out.text).not.toContain("BEGIN");
    expect(out.text).toContain("before");
    expect(out.text).toContain("after");
    expect(out.text).toContain("[redacted]");
  });

  it("redacts Bearer tokens, URL credentials and prose secrets, keeping label/host", () => {
    expect(redactSecrets({ t: "Authorization: Bearer abc123token" })).toEqual({ t: "Authorization: Bearer [redacted]" });
    expect(redactSecrets("see https://user:hunter2@example.com/path")).toBe("see https://[redacted]@example.com/path");
    expect(redactSecrets("see https://ghp_token123@github.com/org/repo.git")).toBe("see https://[redacted]@github.com/org/repo.git");
    expect(redactSecrets("the password is hunter2")).toBe("the password is [redacted]");
  });

  it("still applies the library patterns to plain strings", () => {
    expect(redactSecrets("used sk-live-secret-123 here")).toBe("used [redacted] here");
  });
});

describe("buildExportBundle size cap", () => {
  it("drops oldest transcript items past the cap and flags truncation", async () => {
    const graph = {
      name: "g", goal: "", version: 1,
      nodes: [{ id: "a", title: "A", prompt: "", input: { files: [] }, output: { files: [], summary: true } }],
      edges: [],
    } as Graph;
    const bundle = await buildExportBundle({
      graph,
      live: null,
      maxBytes: 1200,
      transcriptOf: async () => Array.from({ length: 50 }, (_, i) => ({ id: `i${i}`, kind: "ai", text: "x".repeat(200) })),
    });
    expect(Buffer.byteLength(JSON.stringify(bundle), "utf8")).toBeLessThanOrEqual(1200);
    expect((bundle.nodes as any[])[0].transcriptTruncated).toBe(true);
    expect((bundle.meta as any).truncated).toBe(true);
    // Oldest dropped first: what remains is a suffix of the original items.
    const ids = (bundle.nodes as any[])[0].transcript.map((i: any) => i.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids[0]).toBe(`i${50 - ids.length}`);
  });
});
