import { chmod, mkdtemp, mkdir, readFile, readlink, readdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureLaneDeps, lockfileHash } from "./deps-cache.ts";
import { acquireFileLock } from "./filelock.ts";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function lane(lock = "lock-v1"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gv-deps-lane-"));
  roots.push(dir);
  await writeFile(join(dir, "package-lock.json"), lock);
  await writeFile(join(dir, "package.json"), '{"name":"example.invalid"}');
  return dir;
}

async function dataDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "gv-deps-data-"));
  roots.push(dir);
  return dir;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake installer: drops a node_modules whose content names the current lockfile. */
function fakeInstall(counter: { n: number }, delayMs = 0) {
  return async (dir: string) => {
    counter.n++;
    if (delayMs) await sleep(delayMs);
    const lock = await readFile(join(dir, "package-lock.json"), "utf8");
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(dir, "node_modules", "pkg", "index.js"), `deps-for:${lock}\n`);
  };
}

describe("ensureLaneDeps", () => {
  it("miss installs once and populates the cache; a second lane hits it (copied, not linked)", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const a = await lane();
    const miss = await ensureLaneDeps({ laneDir: a, dataDir: data, install: fakeInstall(counter) });
    expect(miss.status).toBe("installed");
    expect(counter.n).toBe(1);
    expect(existsSync(join(data, "deps", miss.hash!, ".complete"))).toBe(true);

    // Mutating lane a's copy must not leak into the cache or lane b.
    await writeFile(join(a, "node_modules", "pkg", "index.js"), "mutated\n");

    const b = await lane();
    const hit = await ensureLaneDeps({ laneDir: b, dataDir: data, install: fakeInstall(counter) });
    expect(hit).toEqual({ status: "hit", hash: miss.hash });
    expect(counter.n).toBe(1);
    expect(await readFile(join(b, "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:lock-v1\n");
    expect((await readdir(b)).filter((n) => n.startsWith(".gv-tmp-"))).toEqual([]);
  });

  it("a lockfile change is a different cache entry", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const a = await lane("lock-v1");
    const first = await ensureLaneDeps({ laneDir: a, dataDir: data, install: fakeInstall(counter) });
    const b = await lane("lock-v2");
    expect(await lockfileHash(b)).not.toBe(first.hash);
    const second = await ensureLaneDeps({ laneDir: b, dataDir: data, install: fakeInstall(counter) });
    expect(second.status).toBe("installed");
    expect(counter.n).toBe(2);
    expect(await readFile(join(b, "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:lock-v2\n");
  });

  it("concurrent prep of two lanes installs once and both end up ready", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const [a, b] = await Promise.all([lane(), lane()]);
    const results = await Promise.all([
      ensureLaneDeps({ laneDir: a, dataDir: data, install: fakeInstall(counter, 80) }),
      ensureLaneDeps({ laneDir: b, dataDir: data, install: fakeInstall(counter, 80) }),
    ]);
    expect(counter.n).toBe(1);
    expect(results.map((r) => r.status).sort()).toEqual(["hit", "installed"]);
    for (const dir of [a, b]) {
      expect(await readFile(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:lock-v1\n");
    }
  });

  it("no lockfile is a no-op; existing node_modules is left alone", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const bare = await mkdtemp(join(tmpdir(), "gv-deps-bare-"));
    roots.push(bare);
    expect(await ensureLaneDeps({ laneDir: bare, dataDir: data, install: fakeInstall(counter) })).toEqual({ status: "none" });

    const ready = await lane();
    await mkdir(join(ready, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(ready, "node_modules", "pkg", "index.js"), "deps-for:lock-v1\n");
    await writeFile(join(ready, "node_modules", ".gv-deps-complete"), `${(await lockfileHash(ready))!}\n`);
    const present = await ensureLaneDeps({ laneDir: ready, dataDir: data, install: fakeInstall(counter) });
    expect(present.status).toBe("present");
    expect(counter.n).toBe(0);
  });

  it("a partial node_modules (no completion marker) is not accepted as present", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const dir = await lane();
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(dir, "node_modules", "pkg", "index.js"), "partial\n");
    const r = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(r.status).toBe("installed");
    expect(counter.n).toBe(1);
    expect(await readFile(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:lock-v1\n");
  });

  it("an incomplete cache entry (no/wrong marker) is not trusted as a hit", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const dir = await lane();
    const hash = (await lockfileHash(dir))!;
    await mkdir(join(data, "deps", hash, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(data, "deps", hash, "node_modules", "pkg", "index.js"), "stale\n");
    await writeFile(join(data, "deps", hash, ".complete"), "not-the-hash");
    const r = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(r.status).toBe("installed");
    expect(counter.n).toBe(1);
    expect(await readFile(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:lock-v1\n");
    expect((await readFile(join(data, "deps", hash, ".complete"), "utf8")).trim()).toBe(hash);
  });

  it("governs from app/ when the root has only an empty lockfile and no package.json", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const seen: string[] = [];
    const install = async (d: string) => {
      seen.push(d);
      await fakeInstall(counter)(d);
    };
    async function appLane(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), "gv-deps-app-"));
      roots.push(dir);
      await writeFile(join(dir, "package-lock.json"), '{"name":"example.invalid","packages":{}}');
      await mkdir(join(dir, "app"));
      await writeFile(join(dir, "app", "package-lock.json"), "app-lock");
      await writeFile(join(dir, "app", "package.json"), '{"name":"example.invalid/app"}');
      return dir;
    }
    const a = await appLane();
    const first = await ensureLaneDeps({ laneDir: a, dataDir: data, install });
    expect(first.status).toBe("installed");
    // Installs run in a sibling staging dir of app/ (swapped in on success), not in place.
    expect(seen).toHaveLength(1);
    expect(seen[0]).not.toBe(join(a, "app"));
    expect(seen[0]!.startsWith(join(a, ".gv-install-app-"))).toBe(true);
    expect(existsSync(seen[0]!)).toBe(false); // staging cleaned up after the swap
    expect((await readdir(a)).filter((n) => n.startsWith(".gv-install-"))).toEqual([]);
    expect(await readFile(join(a, "app", "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:app-lock\n");

    const b = await appLane();
    const second = await ensureLaneDeps({ laneDir: b, dataDir: data, install });
    expect(second).toEqual({ status: "hit", hash: first.hash });
    expect(counter.n).toBe(1);
    expect(await readFile(join(b, "app", "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:app-lock\n");
  });

  it("a lockfile with no matching package.json anywhere is a no-op, never an install", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const dir = await mkdtemp(join(tmpdir(), "gv-deps-nopkg-"));
    roots.push(dir);
    await writeFile(join(dir, "package-lock.json"), '{"name":"example.invalid","packages":{}}');
    expect(await lockfileHash(dir)).toBeNull();
    expect(await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) })).toEqual({ status: "none" });
    expect(counter.n).toBe(0);
  });

  it("a failing cache copy degrades to error instead of throwing, leaving no temp dirs", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const a = await lane();
    await ensureLaneDeps({ laneDir: a, dataDir: data, install: fakeInstall(counter) });
    const b = await lane();
    await chmod(b, 0o555); // the atomic copy's temp dir cannot be created in the lane
    let result: Awaited<ReturnType<typeof ensureLaneDeps>> | undefined;
    try {
      result = await ensureLaneDeps({ laneDir: b, dataDir: data, install: fakeInstall(counter) });
    } finally {
      await chmod(b, 0o755);
    }
    expect(result!.status).toBe("error");
    expect((await readdir(b)).filter((n) => n.startsWith(".gv-tmp-"))).toEqual([]);
  });

  it("a failed publish cleans up its staging dir", async () => {
    const data = await dataDir();
    const dir = await lane();
    const unreadableInstall = async (d: string) => {
      await mkdir(join(d, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(d, "node_modules", "pkg", "index.js"), "secret\n", { mode: 0o000 });
    };
    const r = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: unreadableInstall });
    expect(r.status).toBe("error");
    const leftovers = (await readdir(join(data, "deps"))).filter((n) => n.includes(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("prune never removes an entry whose lock is held (in-flight copy)", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const a = await lane("lock-1");
    const first = await ensureLaneDeps({ laneDir: a, dataDir: data, install: fakeInstall(counter), maxEntries: 1 });
    // Simulate a lane copying from the first entry right now.
    const release = await acquireFileLock(join(data, "deps", `${first.hash}.lock`), { waitMs: 1_000 });
    try {
      const b = await lane("lock-2");
      const second = await ensureLaneDeps({ laneDir: b, dataDir: data, install: fakeInstall(counter), maxEntries: 1 });
      expect(second.status).toBe("installed");
      expect(existsSync(join(data, "deps", first.hash!, ".complete"))).toBe(true);
    } finally {
      await release();
    }
    const c = await lane("lock-3");
    await ensureLaneDeps({ laneDir: c, dataDir: data, install: fakeInstall(counter), maxEntries: 1 });
    expect(existsSync(join(data, "deps", first.hash!, ".complete"))).toBe(false);
  });

  it("a failed install reports error, publishes nothing, and a retry can succeed", async () => {
    const data = await dataDir();
    const dir = await lane();
    const failing = async () => {
      throw new Error("npm ci failed (offline)");
    };
    const failed = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: failing });
    expect(failed.status).toBe("error");
    expect(existsSync(join(data, "deps", failed.hash!, ".complete"))).toBe(false);

    const counter = { n: 0 };
    const retried = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(retried.status).toBe("installed");
    expect(counter.n).toBe(1);
  });

  it("a marker naming a different hash is not present: a rewound lane after a lockfile change reinstalls", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const dir = await lane("lock-v1");
    const first = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(first.status).toBe("installed");
    expect((await readFile(join(dir, "node_modules", ".gv-deps-complete"), "utf8")).trim()).toBe(first.hash);

    // Rewind: lockfile changes but the old tree and its marker stay behind.
    await writeFile(join(dir, "package-lock.json"), "lock-v2");
    const second = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(second.status).toBe("installed");
    expect(counter.n).toBe(2);
    expect(await readFile(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("deps-for:lock-v2\n");
    expect((await readFile(join(dir, "node_modules", ".gv-deps-complete"), "utf8")).trim()).toBe(second.hash);
    expect(second.hash).not.toBe(first.hash);

    // A marker with arbitrary legacy content is likewise not trusted: the
    // matching cache entry is copied over it (no reinstall) and restamped.
    await writeFile(join(dir, "node_modules", ".gv-deps-complete"), "stamped\n");
    const third = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(third).toEqual({ status: "hit", hash: second.hash });
    expect(counter.n).toBe(2);
    expect((await readFile(join(dir, "node_modules", ".gv-deps-complete"), "utf8")).trim()).toBe(second.hash);
  });

  it("sweeps stale hard-kill temp dirs on the next run and keeps fresh ones", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const a = await lane();
    const first = await ensureLaneDeps({ laneDir: a, dataDir: data, install: fakeInstall(counter) });
    const depsDir = join(data, "deps");
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    async function staleDir(path: string, when?: Date) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "leftover"), "x");
      if (when) await utimes(path, when, when);
    }

    const staleStaging = join(depsDir, `${first.hash}.tmp-dead`);
    const freshStaging = join(depsDir, `${first.hash}.tmp-live`);
    await staleDir(staleStaging, old);
    await staleDir(freshStaging);
    const staleLaneTmp = join(depsDir, ".lane-tmp", ".gv-tmp-node_modules-dead");
    await staleDir(staleLaneTmp, old);

    const b = await lane();
    const staleLane = join(b, ".gv-tmp-node_modules-dead"); // legacy lane-local temp
    const freshLane = join(b, ".gv-tmp-node_modules-live");
    await staleDir(staleLane, old);
    await staleDir(freshLane);

    const hit = await ensureLaneDeps({ laneDir: b, dataDir: data, install: fakeInstall(counter) });
    expect(hit.status).toBe("hit");
    expect(existsSync(staleStaging)).toBe(false);
    expect(existsSync(staleLaneTmp)).toBe(false);
    expect(existsSync(staleLane)).toBe(false);
    expect(existsSync(freshStaging)).toBe(true);
    expect(existsSync(freshLane)).toBe(true);
    // Lane copies stage outside the lane: no new temp dirs appear in it.
    expect((await readdir(b)).filter((n) => n.startsWith(".gv-tmp-"))).toEqual([".gv-tmp-node_modules-live"]);
    expect(await readdir(join(depsDir, ".lane-tmp"))).toEqual([]);
  });

  it("prunes oldest entries past the cap", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const hashes: string[] = [];
    for (const lock of ["lock-1", "lock-2", "lock-3"]) {
      const dir = await lane(lock);
      const r = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter), maxEntries: 2 });
      hashes.push(r.hash!);
      await sleep(5); // distinct mtimes for the prune ordering
    }
    expect(existsSync(join(data, "deps", hashes[0]!, ".complete"))).toBe(false);
    expect(existsSync(join(data, "deps", hashes[2]!, ".complete"))).toBe(true);
  });

  it("relative node_modules symlinks stay relative through install, publish, and hit copies", async () => {
    const data = await dataDir();
    const installWithLinks = async (dir: string) => {
      await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
      await mkdir(join(dir, "node_modules", ".bin"), { recursive: true });
      await writeFile(join(dir, "node_modules", "pkg", "cli.js"), "cli\n");
      await symlink(join("..", "pkg", "cli.js"), join(dir, "node_modules", ".bin", "foo"));
    };
    const a = await lane();
    const miss = await ensureLaneDeps({ laneDir: a, dataDir: data, install: installWithLinks });
    expect(miss.status).toBe("installed");
    const linkTarget = join("..", "pkg", "cli.js");
    expect(await readlink(join(a, "node_modules", ".bin", "foo"))).toBe(linkTarget);
    // The cache entry must not carry links into lane a either.
    expect(await readlink(join(data, "deps", miss.hash!, "node_modules", ".bin", "foo"))).toBe(linkTarget);

    const b = await lane();
    const hit = await ensureLaneDeps({ laneDir: b, dataDir: data, install: installWithLinks });
    expect(hit.status).toBe("hit");
    expect(await readlink(join(b, "node_modules", ".bin", "foo"))).toBe(linkTarget);
    // Removing the source lane's tree must not break lane b's link.
    await rm(join(a, "node_modules"), { recursive: true, force: true });
    expect(await readFile(join(b, "node_modules", ".bin", "foo"), "utf8")).toBe("cli\n");
  });

  it("a failed install (npm ci wipes its dir first) leaves the lane's existing deps intact", async () => {
    const data = await dataDir();
    const dir = await lane();
    await mkdir(join(dir, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(dir, "node_modules", "pkg", "index.js"), "old-deps\n");
    // Simulate npm ci: wipe node_modules, write a partial tree, then fail.
    const failingInstall = async (d: string) => {
      await mkdir(join(d, "node_modules", "pkg"), { recursive: true });
      await writeFile(join(d, "node_modules", "pkg", "index.js"), "partial\n");
      throw new Error("npm ci failed (offline)");
    };
    const failed = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: failingInstall });
    expect(failed.status).toBe("error");
    expect(await readFile(join(dir, "node_modules", "pkg", "index.js"), "utf8")).toBe("old-deps\n");
    expect(existsSync(join(data, "deps", failed.hash!, ".complete"))).toBe(false);
    // No install staging dir left behind beside the lane.
    const { dirname, basename } = await import("node:path");
    const siblings = await readdir(dirname(dir));
    expect(siblings.filter((n) => n.startsWith(`.gv-install-${basename(dir)}-`))).toEqual([]);
  });

  it("the present fast path still sweeps stale temp dirs", async () => {
    const data = await dataDir();
    const counter = { n: 0 };
    const dir = await lane();
    const first = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(first.status).toBe("installed");

    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    async function staleDir(path: string, when?: Date) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "leftover"), "x");
      if (when) await utimes(path, when, when);
    }
    const staleStaging = join(data, "deps", `${first.hash}.tmp-dead`);
    const freshStaging = join(data, "deps", `${first.hash}.tmp-live`);
    await staleDir(staleStaging, old);
    await staleDir(freshStaging);
    const staleLaneTmp = join(dir, ".gv-tmp-node_modules-dead");
    await staleDir(staleLaneTmp, old);

    const present = await ensureLaneDeps({ laneDir: dir, dataDir: data, install: fakeInstall(counter) });
    expect(present).toEqual({ status: "present", hash: first.hash });
    expect(counter.n).toBe(1); // no reinstall on the fast path
    expect(existsSync(staleStaging)).toBe(false);
    expect(existsSync(staleLaneTmp)).toBe(false);
    expect(existsSync(freshStaging)).toBe(true);
  });
});
