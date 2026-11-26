import { beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfineError, listFilesTool, readFileTool, resolveInside, searchTool } from "./confined.ts";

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

  it("rejects glob escapes in list_files and search", async () => {
    await rejects(() => listFilesTool(dir, "../*"), /\.\./);
    await rejects(() => listFilesTool(dir, "/etc/*"), /relative/);
    await rejects(() => searchTool(dir, "root", { glob: "/etc/*" }), /relative/);
    expect(await listFilesTool(dir, "src/**")).toContain("src/app.ts");
    expect(await searchTool(dir, "answer")).toContain("src/app.ts:1");
  });
});
