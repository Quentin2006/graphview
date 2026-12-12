// Embedded HTML preview route: confined serving of a node's output files (entry page + assets)
// under its lane workspace or the project dir, with a strict CSP/nosniff/no-store header set.
import { beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createApp } from "./app.ts";
import type { Engine } from "./engine/engine.ts";
import { projectId } from "./engine/paths.ts";
import { normalizeNodeRec } from "./engine/run.ts";
import { PREVIEW_CSP, PREVIEW_MAX_BYTES, readPreviewFile } from "./preview.ts";

let dir: string;
let outside: string;
let laneDir: string;
let laneDir2: string;

const base = () => `/api/projects/${projectId(dir)}/graphs/g/files`;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-preview-"));
  mkdirSync(join(dir, ".graph", "g"), { recursive: true });
  writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ name: "g" }));
  writeFileSync(join(dir, "index.html"), "<h1>project page</h1><link href=\"style.css\"><script src=\"app.js\"></script>");
  writeFileSync(join(dir, "style.css"), "body { color: red; }");
  writeFileSync(join(dir, "app.js"), "console.log(1);");
  writeFileSync(join(dir, "notes.txt"), "plain notes");
  writeFileSync(join(dir, "evil.sh"), "#!/bin/sh\necho pwned\n");
  mkdirSync(join(dir, "sub"), { recursive: true });
  writeFileSync(join(dir, "sub", "page.html"), "<p>nested</p>");
  writeFileSync(join(dir, "big.html"), Buffer.alloc(PREVIEW_MAX_BYTES + 1, "x"));

  outside = mkdtempSync(join(tmpdir(), "graphview-preview-outside-"));
  writeFileSync(join(outside, "secret.html"), "<p>secret</p>");
  symlinkSync(join(outside, "secret.html"), join(dir, "link.html"));
  symlinkSync(outside, join(dir, "escape-dir"));

  laneDir = mkdtempSync(join(tmpdir(), "graphview-preview-lane-"));
  writeFileSync(join(laneDir, "index.html"), "<h1>lane page</h1>");
  mkdirSync(join(laneDir, "sub"), { recursive: true });
  writeFileSync(join(laneDir, "sub", "style.css"), "body { color: blue; }");

  laneDir2 = mkdtempSync(join(tmpdir(), "graphview-preview-lane2-"));
  writeFileSync(join(laneDir2, "index.html"), "<h1>lane2 page</h1>");
  writeFileSync(join(laneDir2, "only-b.html"), "<p>lane B only</p>");
});
describe("preview route (project dir roots, no engine)", () => {
  it('serves from a "/" root (regression: root + sep was "//", so nothing was inside)', async () => {
    const outcome = await readPreviewFile(["/"], relative("/", join(dir, "index.html")));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.bytes.toString()).toContain("project page");
  });

  it("serves the entry html 200 with the right mime and the strict headers", async () => {
    const app = createApp({ projectDir: dir });
    const res = await app.request(`${base()}/index.html`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.headers.get("content-security-policy")).toContain("connect-src 'none'");
    // sandbox + form-action: the same headers protect the ↗ top-level (new-tab) navigation,
    // where the iframe's sandbox attribute no longer applies.
    expect(res.headers.get("content-security-policy")).toContain("sandbox allow-scripts");
    expect(res.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toContain("project page");
  });

  it("serves linked assets (css/js/txt, nested page) with the same headers", async () => {
    const app = createApp({ projectDir: dir });
    const css = await app.request(`${base()}/style.css`);
    expect(css.status).toBe(200);
    expect(css.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(css.headers.get("content-security-policy")).toBe(PREVIEW_CSP);
    const js = await app.request(`${base()}/app.js`);
    expect(js.status).toBe(200);
    expect(js.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    const nested = await app.request(`${base()}/sub/page.html`);
    expect(nested.status).toBe(200);
    expect(await nested.text()).toContain("nested");
    const txt = await app.request(`${base()}/notes.txt`);
    expect(txt.status).toBe(200);
    expect(txt.headers.get("content-type")).toBe("text/plain; charset=utf-8");
  });

  it("rejects traversal: %2f, %2e%2e and encoded absolute paths never serve", async () => {
    const app = createApp({ projectDir: dir });
    for (const suffix of [
      "..%2f..%2fsecret.html",
      "%2e%2e%2fsecret.html",
      "sub%2f..%2f..%2fsecret.html",
      "%2fetc%2fpasswd.html",
      "..%2findex.html",
    ]) {
      const res = await app.request(`${base()}/${suffix}`);
      expect(res.status, suffix).not.toBe(200);
      expect([400, 403, 404], suffix).toContain(res.status);
      expect(((await res.json()) as any).errors?.length).toBeGreaterThan(0);
    }
  });

  it("rejects symlink escapes (file and directory) with 403", async () => {
    const app = createApp({ projectDir: dir });
    for (const suffix of ["link.html", "escape-dir/secret.html"]) {
      const res = await app.request(`${base()}/${suffix}`);
      expect(res.status, suffix).toBe(403);
      expect(((await res.json()) as any).errors[0]).toMatch(/escapes/);
    }
  });

  // Regression (Q-165): swapping sub/ for an outside symlink mid-request must never serve outside.
  it("never serves outside content when a subdir is swapped for a symlink mid-request", async () => {
    const { rename, symlink, unlink } = await import("node:fs/promises");
    writeFileSync(join(outside, "page.html"), "<p>OUTSIDE</p>");
    const sub = join(dir, "sub");
    const parked = join(dir, "parked-sub");
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    let stop = false;
    const swapper = (async () => {
      while (!stop) {
        try {
          await sleep(2);
          await rename(sub, parked);
          await symlink(outside, sub, "dir");
          await sleep(2);
          await unlink(sub);
          await rename(parked, sub);
        } catch { /* inverse steps still run on the next pass */ }
      }
    })();
    try {
      const seen: string[] = [];
      const pending: Promise<void>[] = [];
      const until = Date.now() + 2500;
      while (Date.now() < until) {
        pending.push(readPreviewFile([dir], "sub/page.html").then((out) => {
          seen.push(out.ok ? out.bytes.toString() : `status:${out.status}`);
        }));
        await sleep(1);
      }
      await Promise.all(pending);
      expect(seen.some((s) => s.includes("OUTSIDE"))).toBe(false);
      expect(seen.some((s) => s.includes("nested"))).toBe(true);
    } finally {
      stop = true;
      await swapper;
      await unlink(sub).catch(() => {});
      await rename(parked, sub).catch(() => {});
    }
  }, 30_000);

  it("serves a symlink that stays inside the root", async () => {
    symlinkSync(join(dir, "index.html"), join(dir, "alias.html"));
    const app = createApp({ projectDir: dir });
    const res = await app.request(`${base()}/alias.html`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("project page");
  });

  it("rejects disallowed extensions and oversize files; missing files are 404", async () => {
    const app = createApp({ projectDir: dir });
    const sh = await app.request(`${base()}/evil.sh`);
    expect(sh.status).toBe(403);
    const big = await app.request(`${base()}/big.html`);
    expect(big.status).toBe(413);
    const missing = await app.request(`${base()}/nope.html`);
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as any).errors).toEqual(["no such file"]);
  });

  it("serves a file exactly at the size cap intact (streaming read accumulates all chunks)", async () => {
    writeFileSync(join(dir, "exact.html"), Buffer.alloc(PREVIEW_MAX_BYTES, "x"));
    const app = createApp({ projectDir: dir });
    const res = await app.request(`${base()}/exact.html`);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(PREVIEW_MAX_BYTES);
  });

  it("404s for an unknown graph", async () => {
    const app = createApp({ projectDir: dir });
    const res = await app.request(`/api/projects/${projectId(dir)}/graphs/nope/files/index.html`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as any).errors[0]).toMatch(/no such graph/);
  });

  it("also serves under the legacy /api mount", async () => {
    const app = createApp({ projectDir: dir });
    const res = await app.request("/api/graphs/g/files/index.html");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("project page");
  });
});

describe("preview route (lane workspace roots)", () => {
  // Minimal engine stand-in: only runView is exercised by liveOf. Accepts one workspaceDir
  // (node n1, as before) or a node-id -> workspaceDir map; `isolation`, when given, is set on
  // every live node record (omitted otherwise, exercising the graph-node fallback).
  const fakeEngine = (workspaceDir: string | Record<string, string>, isolation?: string) => ({
    run: {
      runView: async () => {
        const dirs = typeof workspaceDir === "string" ? { n1: workspaceDir } : workspaceDir;
        return {
          status: "done",
          nodes: Object.fromEntries(Object.entries(dirs).map(([id, d]) => [id, {
            status: "done", conversationId: 1, workspaceDir: d, outputFiles: ["index.html"],
            ...(isolation ? { isolation } : {}),
          }])),
          inbox: [],
          lanes: Object.fromEntries(Object.entries(dirs).map(([, d], i) => [`lane${i + 1}`, {
            id: `lane${i + 1}`, dir: d, isolation: isolation ?? "container",
          }])),
        };
      },
    },
  }) as unknown as Engine;

  it("resolves the entry under the node's lane workspaceDir (?node=), ahead of the project dir", async () => {
    const app = createApp({ projectDir: dir, engine: fakeEngine(laneDir) });
    const res = await app.request(`${base()}/index.html?node=n1`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("lane page");
  });

  it("resolves linked assets under the lane even without ?node=", async () => {
    const app = createApp({ projectDir: dir, engine: fakeEngine(laneDir) });
    const res = await app.request(`${base()}/sub/style.css`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("blue");
  });

  it("still confines lane roots: a symlink out of the lane is 403", async () => {
    symlinkSync(join(outside, "secret.html"), join(laneDir, "link.html"));
    const app = createApp({ projectDir: dir, engine: fakeEngine(laneDir) });
    const res = await app.request(`${base()}/link.html?node=n1`);
    expect(res.status).toBe(403);
  });

  it("does not serve another node's lane file through ?node= (cross-node confinement)", async () => {
    const app = createApp({ projectDir: dir, engine: fakeEngine({ n1: laneDir, n2: laneDir2 }) });
    const cross = await app.request(`${base()}/only-b.html?node=n1`);
    expect(cross.status).toBe(404);
    const own = await app.request(`${base()}/only-b.html?node=n2`);
    expect(own.status).toBe(200);
    expect(await own.text()).toContain("lane B only");
    // An unknown node has no workspace at all: no roots, 404 even for a real lane file.
    expect((await app.request(`${base()}/index.html?node=ghost`)).status).toBe(404);
  });

  it("does not serve project-root entry files (.html/.json/.txt) for a container node", async () => {
    writeFileSync(join(dir, "projonly.html"), "<p>project only</p>");
    const app = createApp({ projectDir: dir, engine: fakeEngine(laneDir) });
    // With ?node= pointing at the container node, the project dir is not a root at all.
    expect((await app.request(`${base()}/projonly.html?node=n1`)).status).toBe(404);
    expect((await app.request(`${base()}/.graph/g/graph.json?node=n1`)).status).toBe(404);
    // Without ?node=, entry-type files need a host-node match; this graph has none.
    expect((await app.request(`${base()}/projonly.html`)).status).toBe(404);
    expect((await app.request(`${base()}/index.html`)).status).toBe(404);
    expect((await app.request(`${base()}/.graph/g/graph.json`)).status).toBe(404);
    expect((await app.request(`${base()}/notes.txt`)).status).toBe(404);
  });

  it("does not serve the project root for a waiting container node whose workspaceDir is the default", async () => {
    writeFileSync(join(dir, "projonly.html"), "<p>project only</p>");
    writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ name: "g", nodes: [{ id: "n1", isolation: "container" }] }));
    // Exactly what toView produces for a never-started node: normalizeNodeRec defaults workspaceDir
    // to the project dir. The container must still only read its own lane.
    const engine = {
      run: {
        runView: async () => ({
          status: "running",
          nodes: { n1: normalizeNodeRec({ status: "waiting", isolation: "container" }, "n1", dir) },
          inbox: [],
          lanes: {},
        }),
      },
    } as unknown as Engine;
    const app = createApp({ projectDir: dir, engine });
    expect((await app.request(`${base()}/projonly.html?node=n1`)).status).toBe(404);
    expect((await app.request(`${base()}/.graph/g/graph.json?node=n1`)).status).toBe(404);
  });

  it("serves project files for a host node, with and without ?node=", async () => {
    const app = createApp({ projectDir: dir, engine: fakeEngine({ h1: dir }, "host") });
    const byNode = await app.request(`${base()}/index.html?node=h1`);
    expect(byNode.status).toBe(200);
    expect(await byNode.text()).toContain("project page");
    const noNode = await app.request(`${base()}/index.html`);
    expect(noNode.status).toBe(200);
    expect(await noNode.text()).toContain("project page");
  });

  it("falls back to the graph node's isolation=host when the live record has none", async () => {
    writeFileSync(join(dir, ".graph", "g", "graph.json"), JSON.stringify({ name: "g", nodes: [{ id: "h1", isolation: "host" }] }));
    const emptyWs = mkdtempSync(join(tmpdir(), "graphview-preview-empty-"));
    const app = createApp({ projectDir: dir, engine: fakeEngine({ h1: emptyWs }) });
    const byNode = await app.request(`${base()}/index.html?node=h1`);
    expect(byNode.status).toBe(200);
    expect(await byNode.text()).toContain("project page");
    expect((await app.request(`${base()}/index.html`)).status).toBe(200);
  });

  it("still serves assets without ?node= from the project root (documented residual)", async () => {
    const app = createApp({ projectDir: dir, engine: fakeEngine(laneDir) });
    const res = await app.request(`${base()}/style.css`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("red");
  });
});
