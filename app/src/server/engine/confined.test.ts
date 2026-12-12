import { beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rename, symlink, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { ConfineError, editAnchorHint, listFilesTool, nodeEditFile, nodeReadFile, nodeReadFileOrImage, nodeWriteFile, readFileTool, resolveInRoots, resolveInside, searchTool, setNodeFileRoots, writeNoFollow } from "./confined.ts";
import { runSettings } from "./settings.ts";

// Lets a test swap a directory for a symlink in the window between resolveInRoots and mkdir.
const swapState = vi.hoisted(() => ({ from: null as string | null, to: null as string | null }));
// Lets a test make every FileHandle.read return at most `short` bytes, to exercise short reads.
const readState = vi.hoisted(() => ({ short: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
    open: (async (...args: Parameters<typeof orig.open>) => {
      const fh = await orig.open(...args);
      if (readState.short > 0) {
        const realRead = fh.read.bind(fh);
        fh.read = ((buf: Buffer, off: number, len: number, pos: number) =>
          realRead(buf, off, Math.min(len, readState.short), pos)) as typeof fh.read;
      }
      return fh;
    }) as typeof orig.open,
    mkdir: async (...args: Parameters<typeof orig.mkdir>) => {
      if (swapState.from && swapState.to) {
        const { from, to } = swapState;
        swapState.from = swapState.to = null;
        await orig.rm(from, { recursive: true, force: true });
        await orig.symlink(to, from);
      }
      return orig.mkdir(...args);
    },
  };
});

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

  it('treats "/" as the root of every absolute path', async () => {
    // Regression: root + sep was "//", which no path starts with, so a project at "/" was unreadable.
    expect((await resolveInside("/", relative("/", dir))).abs).toBe(realpathSync(dir));
    expect(await resolveInRoots(["/"], dir)).toBe(realpathSync(dir));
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

  // Regression (Q-165): dirListing must read from the pinned handle, not re-open the path —
  // a subdir swapped for an outside symlink must never list the outside directory's names.
  it("never lists outside names when a subdir is swapped for a symlink mid-read", async () => {
    if (process.platform !== "linux") return; // fd-based listing is Linux-only; other platforms keep the path fallback
    const ws = mkdtempSync(join(tmpdir(), "graphview-confined-listing-ws-"));
    const outside = mkdtempSync(join(tmpdir(), "graphview-confined-listing-out-"));
    mkdirSync(join(ws, "sub"));
    writeFileSync(join(ws, "sub", "inside-name.txt"), "INSIDE\n");
    writeFileSync(join(outside, "outside-secret-name.txt"), "OUTSIDE\n");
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
        } catch { /* inverse steps still run on the next pass */ }
      }
    })();
    try {
      const seen: string[] = [];
      const pending: Promise<void>[] = [];
      const until = Date.now() + 2000;
      while (Date.now() < until) {
        pending.push(readFileTool(ws, "sub")
          .then((t) => { seen.push(t); })
          .catch((e: Error) => { seen.push(e.message); }));
        await sleep(1);
      }
      await Promise.all(pending);
      expect(seen.some((s) => s.includes("outside-secret-name"))).toBe(false);
      expect(seen.some((s) => s.includes("inside-name.txt"))).toBe(true);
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

  it("returns a directory listing (names, kinds, sizes) instead of an error on read of a directory", async () => {
    const out = await readFileTool(dir, "src");
    expect(out).toContain("is a directory");
    expect(out).toContain("app.ts");
    expect(out).toMatch(/app\.ts.*\(\d+ B\)/);
    expect(await readFileTool(dir, ".")).toContain("README.md");

    setNodeFileRoots(990001, { readRoots: [dir], writeRoots: [dir] });
    try {
      expect(await nodeReadFile(990001, "src")).toContain("app.ts");
      await expect(nodeReadFile(990001, "src/APP.ts")).rejects.toThrow(/Did you mean "src\/app\.ts"/);
    } finally { setNodeFileRoots(990001, undefined); }
  });

  it("suggests the nearest existing path for a missing file (case-insensitive and typo)", async () => {
    await expect(readFileTool(dir, "SRC/APP.TS")).rejects.toThrow(/Did you mean "src\/app\.ts"/);
    await expect(readFileTool(dir, "src/ap.ts")).rejects.toThrow(/Did you mean "src\/app\.ts"/);
    await expect(readFileTool(dir, "readm.md")).rejects.toThrow(/Did you mean "README\.md"/);
    const noHit = await readFileTool(dir, "nope/nowhere/at-all.xyz").catch((e: Error) => e.message);
    expect(noHit).toBe(`"nope/nowhere/at-all.xyz" does not exist`);
  });

  it("does not suggest names reached through a symlinked parent escaping the root", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-outside-"));
    writeFileSync(join(outside, "secret-outside.txt"), "secret\n");
    symlinkSync(outside, join(dir, "out-link"));
    const msg = await readFileTool(dir, "out-link/secret-outsid.txt").catch((e: Error) => e.message);
    expect(msg).toMatch(/outside the project|does not exist/);
    expect(msg).not.toContain("secret-outside");
  });

  it("does not suggest a deleted-but-tracked file", async () => {
    const repo = mkdtempSync(join(tmpdir(), "graphview-git-"));
    execFileSync("git", ["init", "-q"], { cwd: repo });
    writeFileSync(join(repo, "deleted-target.txt"), "gone soon\n");
    writeFileSync(join(repo, "keep.txt"), "keep\n");
    execFileSync("git", ["add", "deleted-target.txt", "keep.txt"], { cwd: repo });
    unlinkSync(join(repo, "deleted-target.txt"));
    const msg = await readFileTool(repo, "deleted-target.tx").catch((e: Error) => e.message);
    expect(msg).toBe(`"deleted-target.tx" does not exist`);
  });

  it("truncates a directory listing over 100 entries", async () => {
    const crowded = join(dir, "crowded");
    mkdirSync(crowded);
    for (let i = 0; i < 105; i++) writeFileSync(join(crowded, `f${String(i).padStart(3, "0")}.txt`), "x\n");
    const out = await readFileTool(dir, "crowded");
    expect(out).toContain("f000.txt");
    expect(out).toContain("… and 5 more entries");
    expect(out).not.toContain("f104.txt");
  });

  it("editAnchorHint stays fast on a 20k-line file with very long lines", () => {
    const text = Array.from({ length: 20_000 }, (_, i) => `${"a".repeat(400)}${i}`).join("\n");
    const t0 = Date.now();
    const hint = editAnchorHint(text, `${"b".repeat(400)}\n${"b".repeat(400)}`);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(hint).toContain("closest matching region is lines");
  });

  it("edit failures carry a re-anchor hint: whitespace-only diff, closest region, and duplicate lines", async () => {
    const rel = "edit-target.txt";
    writeFileSync(join(dir, rel), "alpha\nbeta\n  gamma   delta\nomega\nbeta\n");
    setNodeFileRoots(990002, { readRoots: [dir], writeRoots: [dir] });
    try {
      // Whitespace-only difference -> explicit hint naming the line, with the exact text.
      await expect(nodeEditFile(990002, rel, "gamma delta", "x")).rejects.toThrow(/differs only in whitespace at line 3/);
      await expect(nodeEditFile(990002, rel, "gamma delta", "x")).rejects.toThrow(/gamma {3}delta/);
      // Unknown text -> closest matching region with line numbers.
      const msg = await nodeEditFile(990002, rel, "beta\ngamma deltaX", "x").catch((e: Error) => e.message);
      expect(msg).toContain("not found");
      expect(msg).toMatch(/lines 2-3/);
      expect(msg).toContain("gamma");
      // Duplicate oldText -> occurrence line numbers.
      await expect(nodeEditFile(990002, rel, "beta", "x")).rejects.toThrow(/lines 2 and 5/);
      // Success path unchanged.
      expect(await nodeEditFile(990002, rel, "omega", "OMEGA")).toBe(`Edited ${rel}`);
      expect(await readFileTool(dir, rel)).toContain("OMEGA");
    } finally { setNodeFileRoots(990002, undefined); }
  });

  it("resolveInRoots suggests from the containing root, else the best-scoring root", async () => {
    const rootA = mkdtempSync(join(tmpdir(), "graphview-roots-a-"));
    const rootB = mkdtempSync(join(tmpdir(), "graphview-roots-b-"));
    mkdirSync(join(rootA, "src"));
    writeFileSync(join(rootA, "src/app.ts"), "x\n");
    writeFileSync(join(rootB, "apx.ts"), "x\n"); // exact basename match, but in the wrong root
    // Target lives under rootA and rootB is listed first: rootA's near match must win.
    await expect(resolveInRoots([rootB, rootA], join(rootA, "src/apx.ts"))).rejects.toThrow(/Did you mean "src\/app\.ts"/);
    // Target under neither root: the best basename score wins over first-with-any-hit.
    const weak = mkdtempSync(join(tmpdir(), "graphview-roots-weak-"));
    writeFileSync(join(weak, "apz.ts"), "x\n");
    const outside = mkdtempSync(join(tmpdir(), "graphview-roots-outside-"));
    await expect(resolveInRoots([weak, rootB], join(outside, "apx.ts"))).rejects.toThrow(/Did you mean "apx\.ts"/);
  });

  it("editAnchorHint does not claim a whitespace-only diff when long lines differ past 500 chars", () => {
    const prefix = "a".repeat(600);
    const text = `head\n${prefix}   real-tail\nfoot`;
    const hint = editAnchorHint(text, `${prefix} fake-tail`);
    expect(hint).not.toContain("differs only in whitespace");
    expect(hint).toContain("closest matching region is lines 2-2");
    // A genuine whitespace-only diff past char 500 is still claimed.
    expect(editAnchorHint(text, `${prefix} real-tail`)).toContain("differs only in whitespace at line 2");
  });

  it("refuses writes through a dangling symlink (final or intermediate component)", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-write-"));
    const ws = join(base, "ws"), outside = join(base, "outside");
    mkdirSync(ws); mkdirSync(outside);
    symlinkSync(join(outside, "pwned.txt"), join(ws, "evil")); // dangling: target does not exist
    symlinkSync(join(outside, "newdir"), join(ws, "sub")); // dangling intermediate dir
    setNodeFileRoots(9901, { readRoots: [ws], writeRoots: [ws] });
    try {
      await rejects(() => resolveInRoots([ws], "evil", true, ws), /symlink/);
      await rejects(() => nodeWriteFile(9901, "evil", "escaped!\n", ws), /symlink/);
      await rejects(() => resolveInRoots([ws], "sub/evil.txt", true, ws), /symlink/);
      await rejects(() => nodeWriteFile(9901, "sub/evil.txt", "escaped!\n", ws), /symlink/);
      await rejects(() => nodeEditFile(9901, "evil", "a", "b", ws), /symlink/);
    } finally { setNodeFileRoots(9901, undefined); }
    expect(existsSync(join(outside, "pwned.txt"))).toBe(false);
    expect(existsSync(join(outside, "newdir"))).toBe(false);
  });

  it("still writes and edits ordinary files inside the write roots", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-write-"));
    const ws = join(base, "ws");
    mkdirSync(ws);
    setNodeFileRoots(9902, { readRoots: [ws], writeRoots: [ws] });
    try {
      await nodeWriteFile(9902, "nested/new.txt", "hello\n", ws);
      expect(readFileSync(join(ws, "nested/new.txt"), "utf8")).toBe("hello\n");
      await nodeWriteFile(9902, "nested/new.txt", "again\n", ws);
      expect(readFileSync(join(ws, "nested/new.txt"), "utf8")).toBe("again\n");
      await nodeEditFile(9902, "nested/new.txt", "again", "edited", ws);
      expect(readFileSync(join(ws, "nested/new.txt"), "utf8")).toBe("edited\n");
    } finally { setNodeFileRoots(9902, undefined); }
  });

  // Regression (round-2 review): readHandle must loop on short reads, or nodeEditFile's
  // read-modify-write truncates the file after the first short read.
  it("edits the whole file when a read returns short", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-short-"));
    const ws = join(base, "ws");
    mkdirSync(ws);
    writeFileSync(join(ws, "f.txt"), "0123456789\nTARGET\n");
    setNodeFileRoots(9903, { readRoots: [ws], writeRoots: [ws] });
    readState.short = 4;
    try {
      expect(await nodeEditFile(9903, "f.txt", "TARGET", "DONE", ws)).toBe("Edited f.txt");
      expect(readFileSync(join(ws, "f.txt"), "utf8")).toBe("0123456789\nDONE\n");
    } finally {
      readState.short = 0;
      setNodeFileRoots(9903, undefined);
    }
  });

  it("writeNoFollow refuses a symlink final component even when resolve is bypassed", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-write-"));
    const ws = join(base, "ws"), outside = join(base, "outside");
    mkdirSync(ws); mkdirSync(outside);
    writeFileSync(join(outside, "pwned.txt"), "orig\n");
    symlinkSync(join(outside, "pwned.txt"), join(ws, "link"));
    await rejects(() => writeNoFollow(join(ws, "link"), "escaped!\n", "link"), /symlink/);
    expect(readFileSync(join(outside, "pwned.txt"), "utf8")).toBe("orig\n");
  });

  it("never redirects a write outside when an intermediate dir is swapped for a symlink during mkdir", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-write-"));
    const ws = join(base, "ws"), outside = join(base, "outside");
    mkdirSync(join(ws, "a"), { recursive: true }); mkdirSync(outside);
    setNodeFileRoots(9903, { readRoots: [ws], writeRoots: [ws] });
    swapState.from = join(ws, "a"); swapState.to = outside;
    try {
      // Pinned fds may let the write land in the detached directory or reject it; never outside.
      await nodeWriteFile(9903, "a/b/file.txt", "escaped!\n", ws).catch(() => {});
    } finally { swapState.from = swapState.to = null; setNodeFileRoots(9903, undefined); }
    expect(existsSync(join(outside, "b/file.txt"))).toBe(false);
  });

  it("returns a roots-confined image to a vision model and text to a blind one", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-read-"));
    const ws = join(base, "ws");
    mkdirSync(ws);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);
    writeFileSync(join(ws, "shot.png"), png);
    writeFileSync(join(ws, "notes.txt"), "hello\n");
    setNodeFileRoots(9904, { readRoots: [ws], writeRoots: [ws] });
    try {
      expect(await nodeReadFileOrImage(9904, "shot.png", undefined, undefined, { canSee: true }, ws))
        .toMatchObject({ type: "image", image: { rel: "shot.png", mimeType: "image/png", data: png.toString("base64"), size: png.length } });
      expect(await nodeReadFileOrImage(9904, "shot.png", undefined, undefined, { canSee: false, model: "p/blind" }, ws))
        .toEqual({ type: "text", text: "shot.png is an image but the model p/blind cannot read images" });
      expect(await nodeReadFileOrImage(9904, "notes.txt", undefined, undefined, { canSee: true }, ws))
        .toMatchObject({ type: "text", text: expect.stringContaining("hello") });
    } finally { setNodeFileRoots(9904, undefined); }
  });

  it("refuses images outside the roots and over the size limit", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-read-"));
    const ws = join(base, "ws"), outside = join(base, "outside");
    mkdirSync(ws); mkdirSync(outside);
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    writeFileSync(join(outside, "secret.png"), png);
    symlinkSync(join(outside, "secret.png"), join(ws, "link.png"));
    const big = Buffer.alloc(runSettings().uploadMaxBytes + 1);
    png.copy(big);
    writeFileSync(join(ws, "huge.png"), big);
    setNodeFileRoots(9905, { readRoots: [ws], writeRoots: [ws] });
    try {
      await rejects(() => nodeReadFileOrImage(9905, "link.png", undefined, undefined, { canSee: true }, ws), /outside your workspace/);
      await rejects(() => nodeReadFileOrImage(9905, "huge.png", undefined, undefined, { canSee: true }, ws), /8 MB/);
    } finally { setNodeFileRoots(9905, undefined); }
  });

  it("rejects glob escapes in list_files and search", async () => {
    await rejects(() => listFilesTool(dir, "../*"), /\.\./);
    await rejects(() => listFilesTool(dir, "/etc/*"), /relative/);
    await rejects(() => searchTool(dir, "root", { glob: "/etc/*" }), /relative/);
    expect(await listFilesTool(dir, "src/**")).toContain("src/app.ts");
    expect(await searchTool(dir, "answer")).toContain("src/app.ts:1");
  });
});
