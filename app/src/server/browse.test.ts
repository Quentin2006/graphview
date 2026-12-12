import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { browseDir } from "./browse.ts";
import { createApp } from "./app.ts";
import type { BrowseResult } from "../shared/browse.ts";

const tmp = (prefix: string) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

let root: string;
beforeEach(() => { root = tmp("graphview-browse-"); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const ok = async (path: string | undefined, opts?: { showHidden?: boolean }): Promise<BrowseResult> => {
  const out = await browseDir(path, opts);
  if (!out.ok) throw new Error(`expected ok, got ${out.status} ${out.error}`);
  return out.result;
};

describe("browseDir", () => {
  it("lists only sub-directories, sorted case-insensitively", async () => {
    for (const d of ["beta", "Alpha", "charlie"]) mkdirSync(join(root, d));
    writeFileSync(join(root, "file.txt"), "x");
    const r = await ok(root);
    expect(r.path).toBe(root);
    expect(r.home).toBe(homedir());
    expect(r.entries.map((e) => e.name)).toEqual(["Alpha", "beta", "charlie"]);
    expect(r.entries[0]).toEqual({ name: "Alpha", path: join(root, "Alpha"), isProject: false });
  });

  it("hides dot-directories unless showHidden", async () => {
    mkdirSync(join(root, ".secret"));
    mkdirSync(join(root, "vis"));
    expect((await ok(root)).entries.map((e) => e.name)).toEqual(["vis"]);
    expect((await ok(root, { showHidden: true })).entries.map((e) => e.name)).toEqual([".secret", "vis"]);
  });

  it("flags folders containing .git or .graph directories as projects", async () => {
    mkdirSync(join(root, "g", ".git"), { recursive: true });
    mkdirSync(join(root, "p", ".graph"), { recursive: true });
    mkdirSync(join(root, "plain"));
    mkdirSync(join(root, "filegit"));
    writeFileSync(join(root, "filegit", ".git"), "gitdir: x");
    const r = await ok(root);
    expect(Object.fromEntries(r.entries.map((e) => [e.name, e.isProject]))).toEqual({ g: true, p: true, plain: false, filegit: false });
  });

  it("follows symlinks to directories and skips broken ones", async () => {
    mkdirSync(join(root, "real"));
    symlinkSync(join(root, "real"), join(root, "link"));
    symlinkSync(join(root, "missing"), join(root, "broken"));
    writeFileSync(join(root, "f"), "x");
    symlinkSync(join(root, "f"), join(root, "filelink"));
    expect((await ok(root)).entries.map((e) => e.name)).toEqual(["link", "real"]);
  });

  it("resolves symlinked paths to the real path and reports the parent", async () => {
    mkdirSync(join(root, "a", "b"), { recursive: true });
    symlinkSync(join(root, "a"), join(root, "ln"));
    const r = await ok(join(root, "ln"));
    expect(r.path).toBe(join(root, "a"));
    expect(r.parent).toBe(root);
    expect(r.entries.map((e) => e.name)).toEqual(["b"]);
  });

  it("parent of a root-level dir is '/', and null at '/'", async () => {
    expect(dirname(root)).not.toBe(root);
    const top = await ok("/");
    expect(top.path).toBe("/");
    expect(top.parent).toBeNull();
    // Some top-level entries are symlinks elsewhere (/bin) or unreadable (/boot); use a real, readable one.
    // Browsing every entry makes the test depend on the size and speed of the real root, which timed out
    // under CI load: one readable entry is enough to prove a root-level dir's parent is "/".
    let checked = 0;
    for (const e of top.entries) {
      if (realpathSync(e.path) !== e.path) continue;
      const out = await browseDir(e.path);
      if (!out.ok) continue;
      expect(out.result.parent).toBe("/");
      checked++;
      break;
    }
    expect(checked).toBeGreaterThan(0);
  });

  it("defaults to the home directory for an empty path", async () => {
    const home = realpathSync(homedir());
    expect((await ok(undefined)).path).toBe(home);
    expect((await ok("")).path).toBe(home);
  });

  it("rejects relative paths with 400", async () => {
    expect(await browseDir("some/where")).toMatchObject({ ok: false, status: 400 });
  });

  it("404 for a missing path", async () => {
    expect(await browseDir(join(root, "nope"))).toMatchObject({ ok: false, status: 404 });
  });

  it("400 for a file", async () => {
    writeFileSync(join(root, "f.txt"), "x");
    expect(await browseDir(join(root, "f.txt"))).toMatchObject({ ok: false, status: 400 });
  });
});

describe("GET /api/fs/dirs", () => {
  const app = () => createApp({ projectDir: root });

  it("returns the listing as JSON", async () => {
    mkdirSync(join(root, "b"));
    mkdirSync(join(root, "a", ".git"), { recursive: true });
    mkdirSync(join(root, ".h"));
    const res = await app().request(`/api/fs/dirs?path=${encodeURIComponent(root)}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as BrowseResult;
    expect(body.path).toBe(root);
    expect(body.entries).toEqual([
      { name: "a", path: join(root, "a"), isProject: true },
      { name: "b", path: join(root, "b"), isProject: false },
    ]);
    const hidden = (await (await app().request(`/api/fs/dirs?path=${encodeURIComponent(root)}&hidden=1`)).json()) as BrowseResult;
    expect(hidden.entries.map((e) => e.name)).toEqual([".h", "a", "b"]);
  });

  it("defaults to home without a path", async () => {
    const res = await app().request("/api/fs/dirs");
    expect(res.status).toBe(200);
    expect(((await res.json()) as BrowseResult).home).toBe(homedir());
  });

  it("reports failures as { errors } with the status", async () => {
    writeFileSync(join(root, "f"), "x");
    const miss = await app().request(`/api/fs/dirs?path=${encodeURIComponent(join(root, "nope"))}`);
    expect(miss.status).toBe(404);
    expect(((await miss.json()) as { errors: string[] }).errors).toHaveLength(1);
    expect((await app().request("/api/fs/dirs?path=rel")).status).toBe(400);
    expect((await app().request(`/api/fs/dirs?path=${encodeURIComponent(join(root, "f"))}`)).status).toBe(400);
  });
});
