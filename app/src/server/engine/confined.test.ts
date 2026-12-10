import { beforeAll, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfineError, listFilesTool, nodeEditFile, nodeWriteFile, readFileTool, resolveInRoots, resolveInside, searchTool, setNodeFileRoots } from "./confined.ts";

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

  it("rejects glob escapes in list_files and search", async () => {
    await rejects(() => listFilesTool(dir, "../*"), /\.\./);
    await rejects(() => listFilesTool(dir, "/etc/*"), /relative/);
    await rejects(() => searchTool(dir, "root", { glob: "/etc/*" }), /relative/);
    expect(await listFilesTool(dir, "src/**")).toContain("src/app.ts");
    expect(await searchTool(dir, "answer")).toContain("src/app.ts:1");
  });
});
