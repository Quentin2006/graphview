import { constants, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { createApp } from "./app.ts";
import { ARTIFACT_MAX_BYTES, openedInsideFallback } from "./artifacts.ts";
import type { Engine } from "./engine/engine.ts";
import { projectId } from "./engine/paths.ts";

let project: string;
let lane: string;
let outside: string;
const nodeId = "worker";
const base = () => `/api/projects/${projectId(project)}/graphs/g/nodes/${nodeId}/outputs`;

function graph(isolation: "host" | "container" = "host") {
  return { name: "g", goal: "test", version: 1, nodes: [{ id: nodeId, title: "Worker", prompt: "", isolation,
    input: { files: [] }, output: { files: ["out/**"], summary: true } }], edges: [] };
}
function engine(workspaceDir: string, isolation: "host" | "container" = "container") {
  return { run: { runView: async () => ({ status: "done", nodes: { [nodeId]: {
    status: "done", conversationId: 1, lane: "worker-lane", workspaceDir, isolation, outputFiles: ["out/note.md"],
  } }, lanes: { "worker-lane": { id: "worker-lane", dir: workspaceDir, isolation } }, inbox: [] }) } } as unknown as Engine;
}

beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "graphview-artifact-project-"));
  lane = mkdtempSync(join(tmpdir(), "graphview-artifact-lane-"));
  outside = mkdtempSync(join(tmpdir(), "graphview-artifact-outside-"));
  mkdirSync(join(project, ".graph", "g"), { recursive: true });
  writeFileSync(join(project, ".graph", "g", "graph.json"), JSON.stringify(graph()));
  mkdirSync(join(lane, "out"), { recursive: true });
  writeFileSync(join(lane, "out", "note.md"), "# Lane note");
  mkdirSync(join(project, "out"), { recursive: true });
  writeFileSync(join(project, "out", "note.md"), "project file must not be served");
  writeFileSync(join(outside, "secret.md"), "outside secret");
});

describe("node output artifact endpoint", () => {
  it("serves declared artifacts with safe MIME and download headers", async () => {
    const files: Array<[string, string, string]> = [
      ["note.md", "text/markdown; charset=utf-8", "# markdown"],
      ["data.json", "application/json; charset=utf-8", "{}"],
      ["rows.csv", "text/csv; charset=utf-8", "a,b"],
      ["plot.png", "image/png", "PNG"], ["guide.pdf", "application/pdf", "PDF"],
      ["page.html", "text/plain; charset=utf-8", "<script>bad()</script>"],
      ["icon.svg", "text/plain; charset=utf-8", "<svg></svg>"], ["source.ts", "text/plain; charset=utf-8", "plain"],
    ];
    for (const [name, mime, content] of files) writeFileSync(join(lane, "out", name), content);
    const graphWithTypes = graph();
    graphWithTypes.nodes[0]!.output.files = ["out/**"];
    writeFileSync(join(project, ".graph", "g", "graph.json"), JSON.stringify(graphWithTypes));
    const app = createApp({ projectDir: project, engine: engine(lane) });
    for (const [name, mime, content] of files) {
      const res = await app.request(`${base()}/out/${name}`);
      expect(res.status, name).toBe(200);
      expect(res.headers.get("content-type"), name).toBe(mime);
      expect(res.headers.get("content-disposition"), name).toMatch(/^inline; filename=/);
      expect(res.headers.get("x-content-type-options"), name).toBe("nosniff");
      expect(await res.text(), name).toBe(content);
    }
  });

  it("rejects traversal, symlink escapes and files outside the node lane", async () => {
    symlinkSync(join(outside, "secret.md"), join(lane, "out", "escape.md"));
    const app = createApp({ projectDir: project, engine: engine(lane) });
    for (const suffix of ["..%2fsecret.md", "%2e%2e%2fsecret.md", "out%2f..%2f..%2fsecret.md"]) {
      const response = await app.request(`${base()}/${suffix}`);
      expect([400, 403], suffix).toContain(response.status);
    }
    expect((await app.request(`${base()}/out/escape.md`)).status).toBe(403);
    expect((await app.request(`${base()}/out/note.md`)).status).toBe(200);
    // The same declared path in projectDir is not an allowed root for this container node.
    const noLane = createApp({ projectDir: project, engine: engine(join(project, "missing")) });
    expect((await noLane.request(`${base()}/out/note.md`)).status).toBe(404);
  });

  it("rejects engine-excluded paths even when a broad glob declares them", async () => {
    const host = graph("host");
    host.nodes[0]!.output.files = ["**"];
    writeFileSync(join(project, ".graph", "g", "graph.json"), JSON.stringify(host));
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, ".git", "config"), "[core]");
    mkdirSync(join(project, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(project, "node_modules", "pkg", "index.md"), "dep");
    const app = createApp({ projectDir: project, engine: engine(project, "host") });
    for (const suffix of [".graph/g/graph.json", ".git/config", "node_modules/pkg/index.md", ".GIT/config", ".Graph/g/graph.json"]) {
      expect((await app.request(`${base()}/${suffix}`)).status, suffix).toBe(403);
    }
  });

  it("serves a host node from its project root", async () => {
    const host = graph("host");
    host.nodes[0]!.output.files = ["out/**"];
    writeFileSync(join(project, ".graph", "g", "graph.json"), JSON.stringify(host));
    const app = createApp({ projectDir: project, engine: engine(project, "host") });
    const res = await app.request(`${base()}/out/note.md`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("project file must not be served");
  });

  it("rejects a file over the size cap", async () => {
    writeFileSync(join(lane, "out", "big.md"), Buffer.alloc(ARTIFACT_MAX_BYTES + 1));
    const app = createApp({ projectDir: project, engine: engine(lane) });
    expect((await app.request(`${base()}/out/big.md`)).status).toBe(413);
  });

  it("rejects absolute, NUL and intermediate-symlink paths", async () => {
    const broad = graph();
    broad.nodes[0]!.output.files = ["**"];
    writeFileSync(join(project, ".graph", "g", "graph.json"), JSON.stringify(broad));
    symlinkSync(outside, join(lane, "linkdir"));
    const app = createApp({ projectDir: project, engine: engine(lane) });
    expect((await app.request(`${base()}/%2Fetc%2Fpasswd`)).status).toBe(400);
    expect((await app.request(`${base()}/out/note.md%00.md`)).status).toBe(400);
    expect((await app.request(`${base()}/linkdir/secret.md`)).status).toBe(403);
  });

  it("non-Linux fallback rejects an intermediate symlink and an inode swap", async () => {
    symlinkSync(outside, join(lane, "linkdir"));
    const root = await realpath(lane);
    const insideHandle = await open(join(lane, "out", "note.md"), constants.O_RDONLY);
    const outsideHandle = await open(join(outside, "secret.md"), constants.O_RDONLY);
    try {
      const insideStat = await insideHandle.stat();
      const outsideStat = await outsideHandle.stat();
      // Static intermediate symlink: the realpath is outside root even though dev/ino match.
      expect(await openedInsideFallback(root, await realpath(join(lane, "linkdir", "secret.md")), outsideStat)).toBe(false);
      // Swap-back race: the opened inode is no longer the one the path names.
      expect(await openedInsideFallback(root, join(lane, "out", "note.md"), outsideStat)).toBe(false);
      expect(await openedInsideFallback(root, join(lane, "out", "note.md"), insideStat)).toBe(true);
    } finally {
      await insideHandle.close();
      await outsideHandle.close();
    }
  });

  it("rejects a valid but undeclared path", async () => {
    const only = graph();
    only.nodes[0]!.output.files = ["out/note.md"];
    writeFileSync(join(project, ".graph", "g", "graph.json"), JSON.stringify(only));
    writeFileSync(join(lane, "out", "private.md"), "private");
    const app = createApp({ projectDir: project, engine: engine(lane) });
    expect((await app.request(`${base()}/out/private.md`)).status).toBe(403);
  });
});
