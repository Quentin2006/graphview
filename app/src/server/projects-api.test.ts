import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { createProjects, type Projects, validGitSource } from "./projects.ts";
import type { Engine } from "./engine/engine.ts";
import type { ProjectSummary } from "../shared/projects.ts";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const model = { provider: "faux", modelId: "m" };

interface Fake { engine: Engine; closed: boolean; forgotten: string[]; created: string[] }
const fakeEngine = (): Fake => {
  let next = 1;
  const f: Fake = { closed: false, forgotten: [], created: [], engine: null as unknown as Engine };
  f.engine = {
    createArchitect: async ({ graphName }: { graphName: string }) => { f.created.push(graphName); return next++; },
    sendMessage: async () => {},
    hasConversation: async () => true,
    forgetGraph: async (name: string) => { f.forgotten.push(name); },
    close: async () => { f.closed = true; },
    run: { runView: async () => null },
  } as unknown as Engine;
  return f;
};

let defaultDir: string;
let otherDir: string;
let thirdDir: string;
let configDir: string;
let dataDir: string;
let engines: Map<string, Fake>;
let projects: Projects;
let app: ReturnType<typeof createApp>;
let defaultFake: Fake;
let defaultId: string;
let otherId: string;

const json = (method: string, body?: unknown): RequestInit => ({
  method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const addProject = async (path: string): Promise<ProjectSummary> =>
  (await (await app.request("/api/projects", json("POST", { path }))).json()) as ProjectSummary;

beforeEach(async () => {
  configDir = tmp("graphview-pcfg-");
  dataDir = tmp("graphview-pdata-");
  process.env.GRAPHVIEW_CONFIG_DIR = configDir;
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  defaultDir = tmp("graphview-pdef-");
  otherDir = tmp("graphview-poth-");
  thirdDir = tmp("graphview-pthr-");
  engines = new Map();
  defaultFake = fakeEngine();
  projects = createProjects({
    defaultProjectDir: defaultDir,
    models: {} as never,
    defaultEngine: defaultFake.engine,
    makeEngine: async (dir) => { const f = fakeEngine(); engines.set(dir, f); return f.engine; },
  });
  app = createApp({ projectDir: defaultDir, engine: defaultFake.engine, defaultModel: model, projects });
  defaultId = (await (await app.request("/api/projects")).json())[0].id;
  otherId = (await addProject(otherDir)).id;
});

afterEach(async () => {
  await projects.close();
  delete process.env.GRAPHVIEW_CONFIG_DIR;
  delete process.env.GRAPHVIEW_DATA_DIR;
  for (const d of [defaultDir, otherDir, thirdDir, configDir, dataDir]) rmSync(d, { recursive: true, force: true });
});

const createGraph = (prefix: string, name: string, goal = "Build it") =>
  app.request(`${prefix}/graphs`, json("POST", { name, goal }));
const names = async (prefix: string) => (await (await app.request(`${prefix}/graphs`)).json()).map((g: { name: string }) => g.name);

describe("projects API", () => {
  it("lists the default project first, then added ones", async () => {
    const res = await app.request("/api/projects");
    expect(res.status).toBe(200);
    const list = (await res.json()) as ProjectSummary[];
    expect(list.map((p) => p.path)).toEqual([defaultDir, otherDir]);
    expect(list[0]).toMatchObject({ isDefault: true, missing: false, id: defaultId });
    expect(list[1]).toMatchObject({ isDefault: false, missing: false, id: otherId });
  });

  it("adds a project (201) and rejects bad paths and duplicates", async () => {
    const res = await app.request("/api/projects", json("POST", { path: thirdDir }));
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ path: thirdDir, isDefault: false, missing: false });

    for (const path of ["relative/dir", join(thirdDir, "nope")]) {
      const bad = await app.request("/api/projects", json("POST", { path }));
      expect(bad.status).toBe(400);
      expect((await bad.json()).errors).toHaveLength(1);
    }
    const file = join(thirdDir, "f.txt");
    writeFileSync(file, "x");
    expect((await app.request("/api/projects", json("POST", { path: file }))).status).toBe(400);
    expect((await app.request("/api/projects", json("POST", {}))).status).toBe(400);
    expect((await app.request("/api/projects", { method: "POST", body: "{nope", headers: { "content-type": "application/json" } })).status).toBe(400);

    expect((await app.request("/api/projects", json("POST", { path: thirdDir }))).status).toBe(409);
    expect((await app.request("/api/projects", json("POST", { path: defaultDir }))).status).toBe(409);
  });

  it("bootstraps a folder with git and starter files, then registers it", async () => {
    const res = await app.request("/api/projects/bootstrap", json("POST", { parent: thirdDir, name: "brand-new", starter: true }));
    expect(res.status).toBe(201);
    const project = await res.json() as ProjectSummary;
    const target = join(thirdDir, "brand-new");
    expect(project).toMatchObject({ path: target, isDefault: false, missing: false });
    expect(existsSync(join(target, ".git"))).toBe(true);
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe("# brand-new\n");
    expect(existsSync(join(target, ".gitignore"))).toBe(true);
    expect((await (await app.request("/api/projects")).json() as ProjectSummary[]).some((p) => p.path === target)).toBe(true);
    expect((await app.request("/api/projects/bootstrap", json("POST", { parent: thirdDir, name: "brand-new" }))).status).toBe(409);
    expect((await app.request("/api/projects/bootstrap", json("POST", { parent: thirdDir, name: "../escape" }))).status).toBe(400);
    const bare = await app.request("/api/projects/bootstrap", json("POST", { parent: thirdDir, name: "without-starter", starter: false }));
    expect(bare.status).toBe(201);
    expect(existsSync(join(thirdDir, "without-starter", ".git"))).toBe(true);
    expect(existsSync(join(thirdDir, "without-starter", "README.md"))).toBe(false);
  });

  it("clones a local bare repository and registers it", async () => {
    const source = join(thirdDir, "source.git");
    const seed = join(thirdDir, "seed");
    mkdirSync(seed);
    execFileSync("git", ["init", "--", seed]);
    writeFileSync(join(seed, "README.md"), "offline clone\n");
    execFileSync("git", ["-C", seed, "add", "README.md"]);
    execFileSync("git", ["-C", seed, "-c", "user.name=Graphview Test", "-c", "user.email=test@example.invalid", "commit", "-m", "initial"]);
    execFileSync("git", ["init", "--bare", "--", source]);
    execFileSync("git", ["-C", seed, "push", source, "HEAD:main"]);
    execFileSync("git", ["--git-dir", source, "symbolic-ref", "HEAD", "refs/heads/main"]);
    const res = await app.request("/api/projects/clone", json("POST", { source, parent: thirdDir, name: "cloned" }));
    expect(res.status).toBe(201);
    const project = await res.json() as ProjectSummary;
    expect(project.path).toBe(join(thirdDir, "cloned"));
    expect(readFileSync(join(project.path, "README.md"), "utf8")).toBe("offline clone\n");
    expect((await (await app.request("/api/projects")).json() as ProjectSummary[]).some((p) => p.id === project.id)).toBe(true);
  });

  it("rejects dangerous Git transports and option-like URLs", async () => {
    for (const bad of ["-oProxyCommand=bad", "user@example.com:-oProxyCommand=bad", "ext::sh -c evil", "file::/tmp/repo", "file:///tmp/repo", "git://example.com/repo", "http://example.com/repo", "ftp://example.com/repo"]) {
      expect(validGitSource(bad), bad).toBe(false);
      const response = await app.request("/api/projects/clone", json("POST", { source: bad, parent: thirdDir, name: "bad-clone" }));
      expect(response.status, bad).toBe(400);
    }
    expect(validGitSource("https://example.com/org/repo.git")).toBe(true);
    expect(validGitSource("ssh://git@example.com/org/repo.git")).toBe(true);
    expect(validGitSource("git@example.com:org/repo.git")).toBe(true);
    expect(validGitSource("ssh://-oProxyCommand=x/y")).toBe(false);
    expect(validGitSource("git@-evil:repo")).toBe(false);
  });

  it("persists the selected default project", async () => {
    expect((await app.request("/api/projects/default", json("POST", { id: otherId }))).status).toBe(200);
    const list = await (await app.request("/api/projects")).json() as ProjectSummary[];
    expect(list.find((p) => p.id === otherId)?.isDefault).toBe(true);
    expect(list.find((p) => p.id === defaultId)?.isDefault).toBe(false);
    expect((await app.request(`/api/projects/${otherId}`, json("DELETE"))).status).toBe(409);
    expect(readFileSync(join(configDir, "projects.json"), "utf8")).toContain(otherDir);
    const restarted = createProjects({ defaultProjectDir: defaultDir, models: {} as never, makeEngine: async () => fakeEngine().engine });
    expect((await restarted.list()).find((p) => p.id === otherId)?.isDefault).toBe(true);
    await restarted.close();
  });

  it("404s setDefault for an unknown project, and switching back to the built-in default drops defaultProject from the registry", async () => {
    expect((await app.request("/api/projects/default", json("POST", { id: "nope" }))).status).toBe(404);
    expect((await app.request("/api/projects/default", json("POST", { id: otherId }))).status).toBe(200);
    expect(readFileSync(join(configDir, "projects.json"), "utf8")).toContain("defaultProject");
    expect((await app.request("/api/projects/default", json("POST", { id: defaultId }))).status).toBe(200);
    expect(readFileSync(join(configDir, "projects.json"), "utf8")).not.toContain("defaultProject");
    const list = await (await app.request("/api/projects")).json() as ProjectSummary[];
    expect(list.find((p) => p.id === defaultId)?.isDefault).toBe(true);
    expect(list.find((p) => p.id === otherId)?.isDefault).toBe(false);
  });

  it("refuses to clone into an existing folder (409) and keeps it", async () => {
    const target = join(thirdDir, "taken");
    mkdirSync(target);
    writeFileSync(join(target, "mine.txt"), "x");
    const res = await app.request("/api/projects/clone", json("POST", { source: "https://example.com/org/repo.git", parent: thirdDir, name: "taken" }));
    expect(res.status).toBe(409);
    expect(readFileSync(join(target, "mine.txt"), "utf8")).toBe("x");
  });

  it("rolls back the folder it created when the clone fails", async () => {
    const res = await app.request("/api/projects/clone", json("POST", { source: join(thirdDir, "no-such-repo.git"), parent: thirdDir, name: "half-cloned" }));
    expect(res.status).toBe(400);
    expect(existsSync(join(thirdDir, "half-cloned"))).toBe(false);
  });

  it("removes a project without touching its files; refuses the default; 404 when unknown", async () => {
    await createGraph(`/api/projects/${otherId}`, "keep");
    mkdirSync(join(otherDir, ".graph", "keep"), { recursive: true });
    writeFileSync(join(otherDir, "file.txt"), "mine");

    const res = await app.request(`/api/projects/${otherId}`, json("DELETE"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(existsSync(join(otherDir, "file.txt"))).toBe(true);
    expect(existsSync(join(otherDir, ".graph", "keep"))).toBe(true);
    expect(engines.get(otherDir)?.closed).toBe(true);
    expect((await (await app.request("/api/projects")).json()).map((p: ProjectSummary) => p.id)).toEqual([defaultId]);

    expect((await app.request(`/api/projects/${otherId}/graphs`)).status).toBe(404);
    expect((await app.request(`/api/projects/${otherId}`, json("DELETE"))).status).toBe(404);
    expect((await app.request(`/api/projects/${defaultId}`, json("DELETE"))).status).toBe(409);
    expect((await app.request("/api/projects")).status).toBe(200);
  });

  it("creates, lists and deletes graphs inside a project", async () => {
    const base = `/api/projects/${otherId}`;
    expect(await names(base)).toEqual([]);
    const created = await createGraph(base, "alpha", "Do alpha");
    expect(created.status).toBe(201);
    expect(await created.json()).toMatchObject({ name: "alpha", goal: "Do alpha" });
    expect(await names(base)).toEqual(["alpha"]);

    const one = await app.request(`${base}/graphs/alpha`);
    expect(one.status).toBe(200);
    expect(await one.json()).toMatchObject({ draft: true, graph: { name: "alpha", goal: "Do alpha" } });

    expect((await createGraph(base, "alpha")).status).toBe(409);
    expect((await app.request(`${base}/graphs/bad name`)).status).toBe(400);

    const del = await app.request(`${base}/graphs/alpha`, json("DELETE"));
    expect(del.status).toBe(200);
    expect(await del.json()).toEqual({ ok: true, trashId: expect.any(String) });
    expect(await names(base)).toEqual([]);
    expect((await app.request(`${base}/graphs/alpha`, json("DELETE"))).status).toBe(404);
    expect(engines.get(otherDir)?.forgotten).toEqual(["alpha"]);
  });

  it("keeps two projects with the same graph name separate", async () => {
    const other = `/api/projects/${otherId}`;
    const legacy = "/api";
    expect((await createGraph(other, "same", "in other")).status).toBe(201);
    expect((await createGraph(legacy, "same", "in default")).status).toBe(201);

    expect(engines.get(otherDir)?.created).toEqual(["same"]);
    expect(defaultFake.created).toEqual(["same"]);
    expect((await (await app.request(`${other}/graphs/same`)).json()).graph.goal).toBe("in other");
    expect((await (await app.request(`${legacy}/graphs/same`)).json()).graph.goal).toBe("in default");
    // the default project is also reachable by its id, and is the same project as the legacy routes
    expect((await (await app.request(`/api/projects/${defaultId}/graphs/same`)).json()).graph.goal).toBe("in default");

    expect((await app.request(`${other}/graphs/same`, json("DELETE"))).status).toBe(200);
    expect(await names(other)).toEqual([]);
    expect(await names(legacy)).toEqual(["same"]);
    expect(await names(`/api/projects/${defaultId}`)).toEqual(["same"]);
  });

  it("answers 404 for an unknown project and 409 for a missing directory", async () => {
    const res = await app.request("/api/projects/nope/graphs");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ errors: ["no such project"] });
    expect((await app.request("/api/projects/nope/graphs", json("POST", { name: "x", goal: "y" }))).status).toBe(404);
    expect((await app.request("/api/projects/nope/graphs/x/run/stream")).status).toBe(404);

    rmSync(otherDir, { recursive: true, force: true });
    expect((await app.request(`/api/projects/${otherId}/graphs`)).status).toBe(409);
    const list = (await (await app.request("/api/projects")).json()) as ProjectSummary[];
    expect(list.find((p) => p.id === otherId)?.missing).toBe(true);
  });

  it("applies the host and same-origin guards and the body limit to project routes", async () => {
    const base = `/api/projects/${otherId}`;
    expect((await app.request(`${base}/graphs`, { headers: { host: "evil.example" } })).status).toBe(403);
    expect((await app.request("/api/projects", { headers: { host: "evil.example" } })).status).toBe(403);
    const cross = await app.request(`${base}/graphs`, {
      method: "POST", headers: { "content-type": "application/json", host: "127.0.0.1:4317", origin: "http://evil.example" },
      body: JSON.stringify({ name: "x", goal: "y" }),
    });
    expect(cross.status).toBe(403);
    const crossDelete = await app.request(`/api/projects/${otherId}`, {
      method: "DELETE", headers: { origin: "http://evil.example", host: "127.0.0.1:4317" },
    });
    expect(crossDelete.status).toBe(403);
    expect((await (await app.request("/api/projects")).json())).toHaveLength(2);
    const big = await app.request(`${base}/graphs`, json("POST", { name: "x", goal: "g".repeat(2 * 1024 * 1024) }));
    expect(big.status).toBe(413);
    expect(await names(base)).toEqual([]);
  });

  it("reports /api/fs/info: git, graph count, and already-added", async () => {
    mkdirSync(join(thirdDir, ".git"), { recursive: true });
    mkdirSync(join(thirdDir, ".graph", "one"), { recursive: true });
    writeFileSync(join(thirdDir, ".graph", "one", "graph.json"), "{}");
    mkdirSync(join(thirdDir, ".graph", "empty"), { recursive: true });
    const info = async (path: string) =>
      (await (await app.request(`/api/fs/info?path=${encodeURIComponent(path)}`)).json()) as
        { exists: boolean; isGit: boolean; graphCount: number; added: boolean };
    expect(await info(thirdDir)).toEqual({ exists: true, isGit: true, graphCount: 1, added: false });
    expect(await info(otherDir)).toEqual({ exists: true, isGit: false, graphCount: 0, added: true });
    expect(await info(join(thirdDir, "nope"))).toEqual({ exists: false, isGit: false, graphCount: 0, added: false });
    expect((await app.request("/api/fs/info?path=relative")).status).toBe(400);
  });

  it("serves a single project when no registry is passed", async () => {
    const solo = createApp({ projectDir: defaultDir, engine: defaultFake.engine, defaultModel: model });
    const list = (await (await solo.request("/api/projects")).json()) as ProjectSummary[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: defaultId, isDefault: true });
    expect((await solo.request(`/api/projects/${defaultId}/graphs`)).status).toBe(200);
    expect((await solo.request("/api/projects/other/graphs")).status).toBe(404);
    expect((await solo.request(`/api/projects/${defaultId}`, { method: "DELETE" })).status).toBe(409);
  });
});
