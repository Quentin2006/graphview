import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ensureLaneDeps, lockfileHash } from "./deps-cache.ts";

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
    await mkdir(join(ready, "node_modules"), { recursive: true });
    const present = await ensureLaneDeps({ laneDir: ready, dataDir: data, install: fakeInstall(counter) });
    expect(present.status).toBe("present");
    expect(counter.n).toBe(0);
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
});
