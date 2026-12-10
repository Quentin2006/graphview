import { beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { rename, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfineError, listFilesTool, nodeWriteFile, readFileTool, resolveInside, searchTool, setNodeFileRoots } from "./confined.ts";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-confined-"));
  mkdirSync(join(dir, "src"));
  writeFileSync(join(dir, "src/app.ts"), "export const answer = 42;\n");
  writeFileSync(join(dir, "README.md"), "hello\n");
  symlinkSync("/etc/passwd", join(dir, "passwd-link")); // escape attempt
});

const rejects = async (fn: () => Promise<unknown>, re: RegExp) => {
  await expect(fn()).rejects.toBeInstanceOf(ConfineError);
  await expect(fn()).rejects.toThrow(re);
};

describe("Architect tool confinement", () => {
  it("reads a file inside the project", async () => {
    expect(await readFileTool(dir, "src/app.ts")).toContain("42");
  });

  it('rejects a ".." path', async () => {
    await rejects(() => readFileTool(dir, "../outside.txt"), /\.\./);
    await rejects(() => readFileTool(dir, "src/../../outside.txt"), /\.\./);
    await rejects(() => resolveInside(dir, "../x"), /\.\./);
  });

  it("rejects an absolute path", async () => {
    await rejects(() => readFileTool(dir, "/etc/passwd"), /absolute/);
    await rejects(() => resolveInside(dir, "/etc/passwd"), /absolute/);
  });

  it("rejects a symlink that escapes the project", async () => {
    await rejects(() => readFileTool(dir, "passwd-link"), /outside the project/);
    await rejects(() => resolveInside(dir, "passwd-link"), /outside the project/);
  });

  it("caps the search pattern length", async () => {
    await rejects(() => searchTool(dir, "a".repeat(501)), /too long/);
  });

  it("times out a catastrophic regex quickly without blocking the event loop", async () => {
    writeFileSync(join(dir, "catastrophic.txt"), "a".repeat(3000) + "b\n");
    const t0 = Date.now();
    const pending = searchTool(dir, "(a+)+$", { regex: true });
    await new Promise((r) => setTimeout(r, 100));
    // The timer fired while the search was running: the main thread was not blocked.
    expect(Date.now() - t0).toBeLessThan(1000);
    await expect(pending).rejects.toThrow(/timed out/);
    expect(Date.now() - t0).toBeLessThan(5000);
    // The worker was terminated; later searches still work.
    expect(await searchTool(dir, "answer")).toContain("src/app.ts:1");
  });

  // Regression (Q-165): a directory swapped for an outside symlink between the confinement
  // check and the open must never redirect the read/write. The assertion is the invariant
  // (never OUTSIDE), so it holds regardless of how the races interleave.
  it("never reads or writes outside when a subdir is swapped for a symlink mid-operation", async () => {
    const ws = mkdtempSync(join(tmpdir(), "graphview-confined-race-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "graphview-confined-race-out-"));
    mkdirSync(join(ws, "sub"));
    writeFileSync(join(ws, "sub", "secret.txt"), "INSIDE\n");
    writeFileSync(join(outside, "secret.txt"), "OUTSIDE\n");
    const sub = join(ws, "sub");
    const parked = join(ws, "parked-sub");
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
        } catch { /* a reader/write may have raced a step; the inverse steps still run */ }
      }
    })();
    try {
      // Issue reads continuously (not in synchronized batches) so their check->open windows
      // land at uncorrelated offsets against the swapper's flips.
      const reads: string[] = [];
      const pending: Promise<void>[] = [];
      const until = Date.now() + 2500;
      while (Date.now() < until) {
        pending.push(readFileTool(ws, "sub/secret.txt")
          .then((t) => { reads.push(t.includes("OUTSIDE") ? "escaped" : t.includes("INSIDE") ? "inside" : "other"); })
          .catch(() => { reads.push("rejected"); }));
        await sleep(1);
      }
      await Promise.all(pending);
      expect(reads).not.toContain("escaped");
      expect(reads).toContain("inside");

      setNodeFileRoots(4242, { readRoots: [ws], writeRoots: [ws] });
      try {
        for (let round = 0; round < 4; round++) {
          await Promise.all(Array.from({ length: 8 }, (_, i) =>
            nodeWriteFile(4242, "sub/new.txt", `w${round}-${i}`, ws).catch(() => "rejected")));
        }
      } finally { setNodeFileRoots(4242, undefined); }
      expect(existsSync(join(outside, "new.txt"))).toBe(false);
    } finally {
      stop = true;
      await swapper;
      await unlink(sub).catch(() => {});
      await rename(parked, sub).catch(() => {});
    }
  }, 30_000);

  // Regression (Q-165 review): a restart after an in-root symlink must not hand back the
  // pre-symlink directory handle just because the resolved and walked segment counts match.
  it("follows an in-root symlink to a sibling file and keeps trailing segments", async () => {
    const ws = mkdtempSync(join(tmpdir(), "graphview-confined-symlink-"));
    mkdirSync(join(ws, "a"));
    writeFileSync(join(ws, "b.txt"), "B\n");
    writeFileSync(join(ws, "README.md"), "root-file\n");
    symlinkSync("../b.txt", join(ws, "a", "link"));
    symlinkSync("..", join(ws, "a", "up"));
    expect(await readFileTool(ws, "a/link")).toContain("B");
    expect(await readFileTool(ws, "a/up/README.md")).toContain("root-file");
  });

  // Regression (Q-165 review): a symlink loop is a loop (ELOOP), not an escape from the root.
  it("reports a symlink loop as a loop, not an escape", async () => {
    const ws = mkdtempSync(join(tmpdir(), "graphview-confined-loop-"));
    mkdirSync(join(ws, "a"));
    symlinkSync("loop2", join(ws, "a", "loop1"));
    symlinkSync("loop1", join(ws, "a", "loop2"));
    const p = readFileTool(ws, "a/loop1");
    await expect(p).rejects.toBeInstanceOf(ConfineError);
    await expect(p).rejects.toThrow(/too many levels/);
    await expect(p).rejects.not.toThrow(/outside the project/);
  });

  it("rejects glob escapes in list_files and search", async () => {
    await rejects(() => listFilesTool(dir, "../*"), /\.\./);
    await rejects(() => listFilesTool(dir, "/etc/*"), /relative/);
    await rejects(() => searchTool(dir, "root", { glob: "/etc/*" }), /relative/);
    expect(await listFilesTool(dir, "src/**")).toContain("src/app.ts");
    expect(await searchTool(dir, "answer")).toContain("src/app.ts:1");
  });
});
