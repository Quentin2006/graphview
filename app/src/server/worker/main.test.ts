import { afterEach, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveInRoots } from "../engine/confined.ts";
import { WORKER_ARTIFACT, parseWorkerRequest, resolveWorkerPath } from "./main.ts";
import {
  WORKER_MAX_BUNDLE_BYTES, WORKER_MAX_FRAME_BYTES, WORKER_PROTOCOL_VERSION, parseWorkerRequest as parseSharedWorkerRequest,
} from "../../shared/worker-protocol.ts";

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
  // A worker that dies must fail the pending request instead of leaving the test hanging.
  child.once("exit", (code, signal) => {
    for (const p of pending.values()) p.reject(new Error(`worker exited (code ${code}, signal ${signal})${err ? `: ${err}` : ""}`));
    pending.clear();
  });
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
      if (child.exitCode !== null || child.signalCode !== null) return;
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
  // Node 22 hangs indefinitely while waiting for a worker response; see the bug ticket.
  it.skipIf(process.versions.node.startsWith("22"))("handshakes, confines file tools to its root, and fences stale epochs", async () => {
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
    await expect(worker.request("fs.stat", { root: join(root, "0123456789abcdef"), path: lane })).resolves.toMatchObject({ exists: false });
    expect(worker.stderr()).toBe("");
  }, 180_000);

  it("rejects a lane outside <root>/<projectId16>/", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    mkdirSync(join(root, "not-a-project"), { recursive: true });
    worker = startWorker(home);
    await expect(worker.request("lane.ensure", { laneDir: join(root, "not-a-project", "lane"), epoch: 1, branch: "main" }, 1))
      .rejects.toThrow(/projectId16/);
  }, 30_000);

  it("keeps lane.ensure monotonic and refuses a missing epoch file", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    const project = join(root, "0123456789abcdef");
    const lane = join(project, "lane1");
    mkdirSync(project, { recursive: true });
    worker = startWorker(home);

    await worker.request("lane.ensure", { laneDir: lane, epoch: 5, branch: "main" }, 5);
    await expect(worker.request("lane.ensure", { laneDir: lane, epoch: 4, branch: "main" }, 4)).rejects.toThrow(/stale epoch/);
    // The stale attempt did not lower the stored epoch.
    await worker.request("fs.write", { root: lane, path: join(lane, "ok.txt"), content: "x" }, 5);

    const bare = join(project, "bare");
    mkdirSync(bare, { recursive: true });
    await expect(worker.request("fs.write", { root: bare, path: join(bare, "x.txt"), content: "x" }, 0))
      .rejects.toThrow(/stale epoch/);
  }, 30_000);

  it("never lowers the stored epoch under concurrent ensures from several workers", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    const project = join(root, "0123456789abcdef");
    const lane = join(project, "lane1");
    mkdirSync(project, { recursive: true });
    const workers = Array.from({ length: 4 }, () => startWorker(home!));
    const epochFile = join(lane, ".graphview", "epoch");
    const stored = () => Number(readFileSync(epochFile, "utf8"));
    try {
      let base = 0;
      for (let round = 0; round < 5; round++) {
        const epochs = Array.from({ length: 8 }, (_, i) => base + i + 1).sort(() => Math.random() - 0.5);
        await Promise.allSettled(epochs.map((epoch, i) =>
          workers[i % workers.length]!.request("lane.ensure", { laneDir: lane, epoch, branch: "main" }, epoch)));
        // A stale ensure racing a newer one must never win: the highest epoch sticks.
        expect(stored()).toBe(base + epochs.length);
        base += epochs.length;
      }
    } finally {
      await Promise.all(workers.map((w) => w.close()));
    }
  }, 60_000);

  it("fences lane.gc on the caller's epoch", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    const project = join(root, "0123456789abcdef");
    mkdirSync(project, { recursive: true });
    worker = startWorker(home);

    const oldLane = join(project, "old");
    await worker.request("lane.ensure", { laneDir: oldLane, epoch: 2, branch: "main" }, 2);
    const oldStale = `${oldLane}.stale-1`;
    renameSync(oldLane, oldStale);
    const newLane = join(project, "new");
    await worker.request("lane.ensure", { laneDir: newLane, epoch: 5, branch: "main" }, 5);
    const newStale = `${newLane}.stale-1`;
    renameSync(newLane, newStale);
    const unknown = join(project, "unknown.stale-1");
    mkdirSync(unknown);

    expect((await worker.request("lane.gc", { keepDirs: [] }, 4)).removed).toEqual([oldStale]);
    expect(existsSync(oldStale)).toBe(false);
    expect(existsSync(newStale)).toBe(true);
    expect(existsSync(unknown)).toBe(true);

    expect((await worker.request("lane.gc", { keepDirs: [] }, 5)).removed).toEqual([newStale]);
    expect(existsSync(unknown)).toBe(true);
  }, 30_000);

  it("confines fs tools to the lane root, not just the worker root", async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gv-worker-home-")));
    const root = join(home, ".local", "share", "graphview", "workers");
    const laneA = join(root, "1111111111111111", "lane");
    const laneB = join(root, "2222222222222222", "lane");
    worker = startWorker(home);
    await worker.request("lane.ensure", { laneDir: laneA, epoch: 1, branch: "main" }, 1);
    await worker.request("lane.ensure", { laneDir: laneB, epoch: 1, branch: "main" }, 1);
    await worker.request("fs.write", { root: laneB, path: join(laneB, "secret.txt"), content: "secret" }, 1);

    await expect(worker.request("fs.read", { root: laneA, path: join(laneB, "secret.txt") })).rejects.toThrow(/outside/);
    await expect(worker.request("fs.write", { root: laneA, path: join(laneB, "x.txt"), content: "x" }, 1)).rejects.toThrow(/outside/);
    await expect(worker.request("fs.edit", { root: laneA, path: join(laneB, "secret.txt"), oldText: "secret", newText: "x" }, 1))
      .rejects.toThrow(/outside/);
    await expect(worker.request("fs.stat", { root: laneA, path: join(laneB, "secret.txt") })).resolves.toMatchObject({ exists: false });
  }, 30_000);

  it("keeps its request parser in sync with parseWorkerRequest", () => {
    const lines = [
      JSON.stringify({ id: "r1", method: "ping" }),
      JSON.stringify({ id: "r2", method: "exec", params: { container: "c" }, epoch: 3 }),
      JSON.stringify({ id: "", method: "ping" }),
      JSON.stringify({ id: "r".repeat(201), method: "ping" }),
      JSON.stringify({ id: "r", method: "nope" }),
      JSON.stringify({ id: "r", method: "ping", epoch: -1 }),
      JSON.stringify({ id: "r", method: "ping", epoch: 1.5 }),
      "not json", "[]", "null", "{}",
    ];
    for (const line of lines) expect(parseWorkerRequest(line), line).toEqual(parseSharedWorkerRequest(line));
  });
});
