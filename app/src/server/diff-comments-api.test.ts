// D4: POST /graphs/:name/nodes/:node/diff-comments — owner resolution + steer/continue delivery.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";

const graph = {
  name: "g", goal: "Diff comments", version: 1,
  nodes: [
    { id: "a", title: "A", prompt: "work", input: { files: [] }, output: { files: ["src/a.ts"], summary: true } },
    { id: "b", title: "B", prompt: "work", input: { files: [] }, output: { files: ["src/**"], summary: true } },
    // c is on a parallel branch: it covers src/** too and finishes latest, but is NOT an ancestor of m.
    { id: "c", title: "C", prompt: "work", input: { files: [] }, output: { files: ["src/**"], summary: true } },
    { id: "m", title: "M", kind: "milestone", prompt: "review", input: { files: [] }, output: { files: [], summary: true } },
  ],
  edges: [{ from: "a", to: "m", label: "src/a.ts" }, { from: "b", to: "m", label: "src/b.ts" }],
};
let dir: string;
let app: ReturnType<typeof createApp>;
let sent: Array<{ node: string; text: string }>;
let retries: Array<{ node: string; note?: string }>;
/** Nodes the fake engine reports as running; everyone else is finished. */
let running = new Set<string>();

beforeEach(async () => {
  dir = realpathSync(await mkdtemp(join(tmpdir(), "graphview-diff-comments-")));
  await mkdir(join(dir, ".graph", "g"), { recursive: true });
  await writeFile(join(dir, ".graph", "g", "graph.json"), JSON.stringify(graph));
  await writeFile(join(dir, ".graph", "g", "meta.json"), JSON.stringify({ title: "G" }));
  sent = []; retries = []; running = new Set(["a"]);
  const engine = { run: {
    runView: async () => ({
      status: "paused", runId: "run-1", inbox: [], actions: [],
      nodes: {
        a: { status: "running", finishedAt: "2026-01-01T00:00:00.000Z" },
        b: { status: "done", finishedAt: "2026-01-02T00:00:00.000Z" },
        c: { status: "done", finishedAt: "2026-01-04T00:00:00.000Z" },
        m: { status: "done", finishedAt: "2026-01-03T00:00:00.000Z" },
      },
    }),
    sendNodeMessage: async (_name: string, node: string, text: string) => {
      if (!running.has(node)) return { ok: false, reason: "not_running", error: "node is not running" };
      sent.push({ node, text });
      return { ok: true };
    },
    retryNode: async (_name: string, node: string, opts?: { note?: string }) => {
      retries.push({ node, note: opts?.note });
      return { ok: true };
    },
  } };
  app = createApp({ projectDir: dir, engine: engine as never });
});

afterEach(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });

const post = (node: string, body: unknown) => app.request(`/api/graphs/g/nodes/${node}/diff-comments`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const COMMENT = { file: "src/a.ts", text: "rename this", lineStart: 12, lineEnd: 13, hunk: "@@ -10,2 +10,3 @@\n ctx\n+new" };

describe("diff comments (D4)", () => {
  it("steers the owning (running) node with file, lines, hunk and text", async () => {
    const res = await post("a", COMMENT);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, node: "a", delivered: "steered" });
    expect(sent).toHaveLength(1);
    expect(sent[0].node).toBe("a");
    expect(sent[0].text).toContain("src/a.ts:12-13");
    expect(sent[0].text).toContain("@@ -10,2 +10,3 @@");
    expect(sent[0].text).toContain("rename this");
    expect(retries).toEqual([]);
  });

  it("reopens a finished node through the continue path with the comment as its note", async () => {
    // b is done (not in `running`): the steer is refused, so the comment must reopen it via retry.
    const res = await post("b", { ...COMMENT, file: "src/b.ts" });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, node: "b", delivered: "continued" });
    expect(sent).toEqual([]);
    expect(retries).toHaveLength(1);
    expect(retries[0].node).toBe("b");
    expect(retries[0].note).toContain("src/b.ts:12-13");
    expect(retries[0].note).toContain("rename this");
  });

  it("on a milestone diff, routes to the latest-finishing ancestor whose outputs cover the file, ignoring a later parallel-branch node", async () => {
    running = new Set(["a", "b", "c"]);
    const res = await post("m", COMMENT); // src/a.ts is covered by ancestors a and b (b later) and non-ancestor c (latest of all)
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, node: "b", delivered: "steered" });
    expect(sent[0].node).toBe("b");
  });

  it("on a milestone diff with no covering node, asks which node (409 needsNode) unless one is named", async () => {
    const res = await post("m", { ...COMMENT, file: "elsewhere/x.ts" });
    expect(res.status).toBe(409);
    const body = await res.json() as any;
    expect(body.needsNode).toBe(true);
    expect(body.candidates).toEqual([]);
    expect(body.errors[0]).toMatch(/which node/);

    const named = await post("m", { ...COMMENT, file: "elsewhere/x.ts", targetNode: "a" });
    expect(named.status).toBe(200);
    expect(await named.json()).toMatchObject({ node: "a", delivered: "steered" });
  });

  it("validates input", async () => {
    expect((await post("a", { file: "src/a.ts", text: " " })).status).toBe(400);
    expect((await post("a", { text: "hi" })).status).toBe(400);
    expect((await post("a", { ...COMMENT, lineStart: 5, lineEnd: 2 })).status).toBe(400);
    expect((await post("a", { ...COMMENT, lineStart: 0 })).status).toBe(400);
    expect((await post("nope", COMMENT)).status).toBe(404);
    expect((await post("m", { ...COMMENT, targetNode: "nope" })).status).toBe(404);
    expect(sent).toEqual([]);
  });
});
