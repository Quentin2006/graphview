import { mkdtemp, mkdir, rm, writeFile, readdir } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Models } from "@earendil-works/pi-ai";
import type { Engine } from "./engine/engine.ts";
import { projectId } from "./engine/paths.ts";
import { createProjects } from "./projects.ts";

let root: string;
let defaultDir: string;
let prevConfig: string | undefined;
const models = {} as Models;

const real = (p: string) => realpathSync(p);
const mkProject = async (name: string) => {
  const p = join(root, name);
  await mkdir(p, { recursive: true });
  return p;
};

function fakeFactory() {
  const made: string[] = [];
  const closed: string[] = [];
  const makeEngine = vi.fn(async (dir: string) => {
    made.push(dir);
    await new Promise((r) => setTimeout(r, 10));
    return { close: async () => { closed.push(dir); } } as unknown as Engine;
  });
  return { made, closed, makeEngine };
}

beforeEach(async () => {
  root = real(await mkdtemp(join(tmpdir(), "gv-projects-")));
  prevConfig = process.env.GRAPHVIEW_CONFIG_DIR;
  process.env.GRAPHVIEW_CONFIG_DIR = join(root, "config");
  defaultDir = await mkProject("default");
});
afterEach(async () => {
  if (prevConfig === undefined) delete process.env.GRAPHVIEW_CONFIG_DIR;
  else process.env.GRAPHVIEW_CONFIG_DIR = prevConfig;
  await rm(root, { recursive: true, force: true });
});

describe("projects registry", () => {
  it("lists the default project first, then added ones in insertion order", async () => {
    const f = fakeFactory();
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    const b = await mkProject("b");
    const a = await mkProject("a");
    expect((await projects.add(b)).ok).toBe(true);
    expect((await projects.add(a)).ok).toBe(true);
    const list = await projects.list();
    expect(list.map((p) => p.name)).toEqual(["default", "b", "a"]);
    expect(list[0]).toEqual({ id: projectId(defaultDir), name: "default", path: defaultDir, isDefault: true, missing: false });
    expect(list.slice(1).every((p) => !p.isDefault && !p.missing)).toBe(true);
  });

  it("validates add: relative, missing, non-directory, duplicate", async () => {
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: fakeFactory().makeEngine });
    expect(await projects.add("relative/dir")).toMatchObject({ ok: false, status: 400 });
    expect(await projects.add(join(root, "nope"))).toMatchObject({ ok: false, status: 400 });
    const file = join(root, "file.txt");
    await writeFile(file, "x");
    expect(await projects.add(file)).toMatchObject({ ok: false, status: 400 });
    const p = await mkProject("p");
    expect(await projects.add(p)).toMatchObject({ ok: true });
    expect(await projects.add(p)).toMatchObject({ ok: false, status: 409 });
    expect(await projects.add(defaultDir)).toMatchObject({ ok: false, status: 409 });
    expect(await projects.add(join(p, "..", basename(p)))).toMatchObject({ ok: false, status: 409 });
  });

  it("refuses to remove the default project, 404 for unknown ids", async () => {
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: fakeFactory().makeEngine });
    expect(await projects.remove(projectId(defaultDir))).toMatchObject({ ok: false, status: 409 });
    expect(await projects.remove("nope")).toMatchObject({ ok: false, status: 404 });
    expect((await projects.list()).length).toBe(1);
  });

  it("creates one engine per project even under concurrent get", async () => {
    const f = fakeFactory();
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    const added = await projects.add(await mkProject("p"));
    if (!added.ok) throw new Error("add failed");
    const id = added.project.id;
    const got = await Promise.all([projects.get(id), projects.get(id), projects.get(id)]);
    expect(f.makeEngine).toHaveBeenCalledTimes(1);
    expect(got[0]!.engine).toBe(got[1]!.engine);
    expect(got[0]!.projectDir).toBe(added.project.path);
    expect(await projects.get("unknown")).toBeNull();
    await projects.get(projectId(defaultDir));
    expect(f.makeEngine).toHaveBeenCalledTimes(2);
  });

  it("uses the supplied default engine instead of creating one", async () => {
    const f = fakeFactory();
    const defaultEngine = { close: async () => { f.closed.push("default"); } } as unknown as Engine;
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine, defaultEngine });
    expect((await projects.get(projectId(defaultDir)))!.engine).toBe(defaultEngine);
    expect(f.makeEngine).not.toHaveBeenCalled();
    await projects.close();
    expect(f.closed).toEqual(["default"]);
  });

  it("remove closes the engine and leaves the project files alone; close closes the rest", async () => {
    const f = fakeFactory();
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    const dir = await mkProject("p");
    await writeFile(join(dir, "keep.txt"), "x");
    const added = await projects.add(dir);
    if (!added.ok) throw new Error("add failed");
    await projects.get(added.project.id);
    await projects.get(projectId(defaultDir));
    expect(await projects.remove(added.project.id)).toEqual({ ok: true });
    expect(f.closed).toEqual([dir]);
    expect(await readdir(dir)).toEqual(["keep.txt"]);
    expect(await projects.get(added.project.id)).toBeNull();
    await projects.close();
    expect(f.closed).toEqual([dir, defaultDir]);
  });

  it("a project whose directory vanished is listed as missing and get returns null", async () => {
    const f = fakeFactory();
    const projects = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    const dir = await mkProject("gone");
    const added = await projects.add(dir);
    if (!added.ok) throw new Error("add failed");
    await rm(dir, { recursive: true });
    expect((await projects.list())[1]).toMatchObject({ name: "gone", missing: true });
    expect(await projects.get(added.project.id)).toBeNull();
    expect(f.makeEngine).not.toHaveBeenCalled();
  });

  it("persists across instances and tolerates a corrupt file", async () => {
    const f = fakeFactory();
    const one = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    const a = await mkProject("a");
    const b = await mkProject("b");
    await one.add(a);
    await one.add(b);
    const two = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    expect((await two.list()).map((p) => p.name)).toEqual(["default", "a", "b"]);
    const removed = (await two.list())[1]!;
    await two.remove(removed.id);
    const three = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    expect((await three.list()).map((p) => p.name)).toEqual(["default", "b"]);

    await writeFile(join(process.env.GRAPHVIEW_CONFIG_DIR!, "projects.json"), "{not json");
    const four = createProjects({ defaultProjectDir: defaultDir, models, makeEngine: f.makeEngine });
    expect((await four.list()).map((p) => p.name)).toEqual(["default"]);
    expect(await four.add(a)).toMatchObject({ ok: true });
  });
});
