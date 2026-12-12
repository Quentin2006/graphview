import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";
import { cancelPrewarm, resetPodmanCache, resetPrewarm, shutdownPrewarm, type CliRunner, type CliResult } from "./engine/podman.ts";

const ok = (stdout = ""): CliResult => ({ ok: true, code: 0, stdout, stderr: "" });
const fail = (stderr: string): CliResult => ({ ok: false, code: 1, stdout: "", stderr });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false>, what: string): Promise<T> {
  for (let i = 0; i < 200; i++) { const v = await fn(); if (v) return v; await sleep(10); }
  throw new Error(`timeout: ${what}`);
}

let projectDir: string;
let dataDir: string;
let bundled: string;
let app: ReturnType<typeof createApp>;

interface FakeOpts {
  available?: boolean;
  /** build never finishes on its own; only the abort signal (or test cleanup) ends it. */
  hangBuild?: boolean;
}
function fakeRunner({ available = true, hangBuild = false }: FakeOpts = {}): CliRunner {
  return async (args, opts = {}) => {
    if (args[0] === "version") return available ? ok("9.9.9\n") : fail("podman: command not found");
    if (args[0] === "image") return fail("no such image"); // image exists -> not built yet
    if (args[0] === "build") {
      opts.onOutput?.("STEP 1/2: FROM example.invalid/base:latest\n", "stdout");
      opts.onOutput?.("Pulling example.invalid/base:latest...\n", "stdout");
      if (hangBuild && !opts.signal?.aborted) {
        return await new Promise<CliResult>((resolve) => {
          const t = setTimeout(() => resolve(ok("built\n")), 60_000);
          opts.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            resolve({ ok: false, code: 137, stdout: "", stderr: "\nbuild aborted" });
          }, { once: true });
        });
      }
      await sleep(20);
      opts.onOutput?.("COMMIT graphview-x\n", "stdout");
      return ok("built\n");
    }
    return ok("");
  };
}

const mount = (runner: CliRunner) => {
  app = createApp({ projectDir, dataDir, bundledDockerfile: bundled, prewarmRunner: runner });
};
const prewarm = async () => (await (await app.request("/api/podman/prewarm")).json()) as { status: string; lines: string[]; error?: string; imageTag?: string };

beforeEach(() => {
  resetPrewarm();
  resetPodmanCache();
  projectDir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-prewarm-proj-")));
  dataDir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-prewarm-data-")));
  bundled = join(projectDir, "Dockerfile");
  writeFileSync(bundled, "FROM example.invalid/base:latest\nRUN true\n", "utf8");
});
afterEach(async () => {
  cancelPrewarm();
  resetPrewarm();
  resetPodmanCache();
  await app?.close();
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe("container image prewarm API", () => {
  it("starts a background build, streams its lines, and finishes done with the image tag", async () => {
    mount(fakeRunner());
    const res = await app.request("/api/podman/prewarm", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(202);
    const done = await until(async () => {
      const s = await prewarm();
      return s.status === "done" ? s : undefined;
    }, "prewarm done");
    expect(done.imageTag).toMatch(/^graphview-[0-9a-f]{16}$/);
    expect(done.lines.join("\n")).toContain("FROM example.invalid/base:latest");
    expect(done.lines.join("\n")).toContain(`Image built: ${done.imageTag}`);
  });

  it("refuses a second start with 409 while one is running, and cancellation stops it", async () => {
    mount(fakeRunner({ hangBuild: true }));
    const first = await app.request("/api/podman/prewarm", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(first.status).toBe(202);
    await until(async () => ((await prewarm()).lines.some((l) => l.includes("Pulling")) ? true : undefined), "build output streamed");
    const second = await app.request("/api/podman/prewarm", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(second.status).toBe(409);

    const cancel = await app.request("/api/podman/prewarm/cancel", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(cancel.status).toBe(200);
    const cancelled = await until(async () => {
      const s = await prewarm();
      return s.status === "cancelled" ? s : undefined;
    }, "prewarm cancelled");
    expect(cancelled.lines.join("\n")).toContain("Prewarm cancelled.");
  });

  it("shutdownPrewarm aborts a running build and waits for it to settle (not orphaned)", async () => {
    mount(fakeRunner({ hangBuild: true }));
    const first = await app.request("/api/podman/prewarm", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(first.status).toBe(202);
    await until(async () => ((await prewarm()).lines.some((l) => l.includes("Pulling")) ? true : undefined), "build output streamed");
    const started = Date.now();
    await shutdownPrewarm(2_000);
    expect(Date.now() - started).toBeLessThan(2_000);
    const settled = await prewarm();
    expect(settled.status).toBe("cancelled");
    expect(settled.lines.join("\n")).toContain("Prewarm cancelled.");
    // No running job left: a second shutdown is a no-op.
    await shutdownPrewarm(100);
  });

  it("answers 503 gracefully when podman is missing (no crash, no job started)", async () => {
    mount(fakeRunner({ available: false }));
    const res = await app.request("/api/podman/prewarm", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ errors: [expect.stringContaining("Podman is not available")] });
    expect((await prewarm()).status).toBe("idle");
  });

  it("reports idle before anything ran", async () => {
    mount(fakeRunner());
    expect(await prewarm()).toEqual({ status: "idle", lines: [] });
  });
});
