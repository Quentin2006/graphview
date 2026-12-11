import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveInRoots } from "../engine/confined.ts";
import { WORKER_ARTIFACT, resolveWorkerPath } from "./main.ts";
import { WORKER_MAX_BUNDLE_BYTES, WORKER_MAX_FRAME_BYTES, WORKER_PROTOCOL_VERSION } from "../../shared/worker-protocol.ts";

const mainPath = fileURLToPath(new URL("./main.ts", import.meta.url));

interface WorkerProc {
  request(method: string, params?: unknown, epoch?: number): Promise<any>;
  stderr(): string;
  close(): Promise<void>;
}

function startWorker(home: string): WorkerProc {
  const child: ChildProcess = spawn(process.execPath, [mainPath], {
    env: { ...process.env, HOME: home },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let err = "";
  let nextId = 0;
  const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void }>();
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (!line.trim()) continue;
      const frame = JSON.parse(line) as { id: string; ok: boolean; result?: unknown; error?: string };
      const p = pending.get(frame.id);
      if (!p) continue;
      pending.delete(frame.id);
      if (frame.ok) p.resolve(frame.result);
      else p.reject(new Error(frame.error));
    }
  });
  child.stderr!.setEncoding("utf8");
  child.stderr!.on("data", (chunk: string) => { err += chunk; });
  return {
    request(method, params, epoch) {
      const id = `t${++nextId}`;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        child.stdin!.write(JSON.stringify({ id, method, ...(params !== undefined ? { params } : {}), ...(epoch !== undefined ? { epoch } : {}) }) + "\n");
      });
    },
    stderr: () => err,
    async close() {
      if (child.exitCode !== null) return;
      const exited = new Promise<void>((r) => child.once("exit", () => r()));
      child.stdin!.end();
      child.kill("SIGKILL");
      await exited;
    },
  };
}

let worker: WorkerProc | undefined;
let home: string | undefined;

afterEach(async () => {
  await worker?.close();
  worker = undefined;
  if (home) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

describe("worker path confinement", () => {
  it("keeps its duplicated runtime constants in sync with the shared protocol", () => {
    expect(WORKER_ARTIFACT).toEqual({
      protocol: WORKER_PROTOCOL_VERSION,
      maxFrameBytes: WORKER_MAX_FRAME_BYTES,
      maxBundleBytes: WORKER_MAX_BUNDLE_BYTES,
    });
  });

  it("matches resolveInRoots for existing, missing, escaping and write paths", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-root-")));
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "a.txt"), "x");
    const cases = ["sub/a.txt", join(root, "sub", "a.txt"), "missing.txt", "sub/../sub/a.txt", "../escape",
      join(root, "sub", "new.txt"), "/etc/passwd"];
    for (const p of cases) {
      for (const forWrite of [false, true]) {
        const mine = await resolveWorkerPath(root, p, forWrite).then((v) => ({ ok: true, v }), () => ({ ok: false }));
        const theirs = await resolveInRoots([root], p, forWrite).then((v) => ({ ok: true, v }), () => ({ ok: false }));
        expect(mine.ok, `${p} forWrite=${forWrite}`).toBe(theirs.ok);
        if ("v" in mine && "v" in theirs) expect(mine.v).toBe(theirs.v);
      }
    }
    rmSync(root, { recursive: true, force: true });
  });
});

describe("worker program", () => {
  it("handshakes, confines file tools to its root, and fences stale epochs", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    const lane = join(root, "0123456789abcdef", "lane1");
    mkdirSync(join(root, "0123456789abcdef"), { recursive: true });
    worker = startWorker(home);

    const hello = await worker.request("hello");
    expect(hello.protocol).toBe(1);
    expect(hello.version).toMatch(/^[a-f0-9]{64}$/);
    expect(hello.root).toBe(realpathSync(root));
    expect(hello.uid).toBe(process.getuid?.() ?? -1);

    await expect(worker.request("ping")).resolves.toBe("pong");
    await worker.request("lane.ensure", { laneDir: lane, epoch: 1, branch: "main" }, 1);

    await worker.request("fs.write", { root: lane, path: join(lane, "a.txt"), content: "hello" }, 1);
    const read = await worker.request("fs.read", { root: lane, path: join(lane, "a.txt") });
    expect(read).toMatchObject({ content: "hello", truncated: false, bytes: 5 });

    await expect(worker.request("fs.write", { root: lane, path: join(lane, "b.txt"), content: "x" }, 2))
      .rejects.toThrow(/stale epoch/);
    await expect(worker.request("fs.read", { root: lane, path: "/etc/passwd" })).rejects.toThrow(/outside the worker root/);
    await expect(worker.request("fs.write", { root: lane, path: join(lane, "c.txt"), content: "x" }))
      .rejects.toThrow(/missing its epoch/);

    await worker.request("lane.remove", { laneDir: lane }, 1);
    await expect(worker.request("fs.stat", { root: root, path: lane })).resolves.toMatchObject({ exists: false });
    expect(worker.stderr()).toBe("");
  }, 30_000);

  it("rejects a lane outside <root>/<projectId16>/", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    mkdirSync(join(root, "not-a-project"), { recursive: true });
    worker = startWorker(home);
    await expect(worker.request("lane.ensure", { laneDir: join(root, "not-a-project", "lane"), epoch: 1, branch: "main" }, 1))
      .rejects.toThrow(/projectId16/);
  }, 30_000);
});
