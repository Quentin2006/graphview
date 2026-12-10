import { beforeAll, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfineError, listFilesTool, nodeEditFile, nodeReadFileOrImage, nodeWriteFile, readFileTool, resolveInRoots, resolveInside, searchTool, setNodeFileRoots, writeNoFollow } from "./confined.ts";
import { runSettings } from "./settings.ts";

// Lets a test swap a directory for a symlink in the window between resolveInRoots and mkdir.
const swapState = vi.hoisted(() => ({ from: null as string | null, to: null as string | null }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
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

  it("writeNoFollow refuses a symlink final component even when resolve is bypassed", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-write-"));
    const ws = join(base, "ws"), outside = join(base, "outside");
    mkdirSync(ws); mkdirSync(outside);
    writeFileSync(join(outside, "pwned.txt"), "orig\n");
    symlinkSync(join(outside, "pwned.txt"), join(ws, "link"));
    await rejects(() => writeNoFollow(join(ws, "link"), "escaped!\n", "link"), /symlink/);
    expect(readFileSync(join(outside, "pwned.txt"), "utf8")).toBe("orig\n");
  });

  it("re-resolves after mkdir so an intermediate dir swapped for a symlink cannot redirect the write", async () => {
    const base = mkdtempSync(join(tmpdir(), "graphview-confined-write-"));
    const ws = join(base, "ws"), outside = join(base, "outside");
    mkdirSync(join(ws, "a"), { recursive: true }); mkdirSync(outside);
    setNodeFileRoots(9903, { readRoots: [ws], writeRoots: [ws] });
    swapState.from = join(ws, "a"); swapState.to = outside;
    try {
      await rejects(() => nodeWriteFile(9903, "a/b/file.txt", "escaped!\n", ws), /outside/);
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
