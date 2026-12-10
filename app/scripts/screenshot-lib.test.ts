import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { publishScreenshot, waitForServer } from "./screenshot-lib.ts";

const alive = { exitCode: null as number | null };
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function serve(): Promise<string> {
  const server = createServer((_req, res) => res.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${port}/`;
}

async function closedPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("waitForServer", () => {
  it("resolves once the server answers", async () => {
    await expect(waitForServer(await serve(), alive, 5, 5)).resolves.toBeUndefined();
  });

  it("rejects when nothing answers", async () => {
    const url = `http://127.0.0.1:${await closedPort()}/`;
    await expect(waitForServer(url, alive, 3, 5)).rejects.toThrow("did not answer");
  });

  it("rejects when the child exited", async () => {
    const url = `http://127.0.0.1:${await closedPort()}/`;
    await expect(waitForServer(url, { exitCode: 1 }, 3, 5)).rejects.toThrow("server exited (1)");
  });

  it("rejects when the port answers but the child exited", async () => {
    const url = await serve();
    let exitCode: number | null = null;
    const child = { get exitCode() { return exitCode; } };
    setTimeout(() => { exitCode = 1; }, 2);
    await expect(waitForServer(url, child, 5, 10)).rejects.toThrow("server exited (1)");
  });
});

describe("publishScreenshot", () => {
  it("moves a written screenshot into place", () => {
    const dir = mkdtempSync(join(tmpdir(), "graphview-shot-lib-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const temp = join(dir, "shot.png");
    const out = join(dir, "screenshot.png");
    writeFileSync(temp, "png");
    publishScreenshot(temp, out);
    expect(readFileSync(out, "utf8")).toBe("png");
  });

  it("copies when temp and output are on different filesystems", (ctx) => {
    const src = mkdtempSync(join(tmpdir(), "graphview-shot-src-"));
    const dst = mkdtempSync(join(process.cwd(), ".graphview-shot-dst-"));
    try {
      // rename(2) only fails with EXDEV across filesystems; skip where there is one.
      if (statSync(src).dev === statSync(dst).dev) {
        ctx.skip();
        return;
      }
      const temp = join(src, "shot.png");
      const out = join(dst, "screenshot.png");
      writeFileSync(temp, "png");
      publishScreenshot(temp, out);
      expect(readFileSync(out, "utf8")).toBe("png");
    } finally {
      rmSync(src, { recursive: true, force: true });
      rmSync(dst, { recursive: true, force: true });
    }
  });

  it("throws when Chrome wrote no screenshot", () => {
    const dir = mkdtempSync(join(tmpdir(), "graphview-shot-lib-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    expect(() => publishScreenshot(join(dir, "missing.png"), join(dir, "screenshot.png"))).toThrow("wrote no screenshot");
  });
});
