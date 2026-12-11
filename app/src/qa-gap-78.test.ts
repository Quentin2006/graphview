import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireFileLock, LockHeldError } from "./server/engine/filelock.ts";
import { classifyModelFailure, normalizeNodeRec } from "./server/engine/run.ts";

const dirs: string[] = [];
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "gv-gap78-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });

describe("filelock documented acquisition/release contract", () => {
  it("acquires an absent lock atomically and removes its own token on release", async () => {
    const dir = await fixture();
    const path = join(dir, "job.lock");
    const release = await acquireFileLock(path);
    expect(await readFile(path, "utf8")).toMatch(new RegExp(`^${process.pid}:\\d+:`));
    await release();
    await expect(readFile(path, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports live-owner contention immediately and preserves the holder", async () => {
    const dir = await fixture();
    const path = join(dir, "job.lock");
    const release = await acquireFileLock(path);
    const token = await readFile(path, "utf8");
    await expect(acquireFileLock(path)).rejects.toBeInstanceOf(LockHeldError);
    expect(await readFile(path, "utf8")).toBe(token);
    await release();
  });

  it("cleans stale temporary files and takes over an unambiguously dead pid", async () => {
    const dir = await fixture();
    const path = join(dir, "job.lock");
    await writeFile(`${path}.99999999.abandoned.tmp`, "partial");
    await writeFile(path, "99999999:dead-owner-token");
    const release = await acquireFileLock(path);
    expect(await readFile(path, "utf8")).toMatch(new RegExp(`^${process.pid}:\\d+:`));
    expect((await readdir(dir)).some((name) => name.endsWith(".tmp"))).toBe(false);
    await release();
  });

  it("does not remove a lock whose token was replaced after acquisition", async () => {
    const dir = await fixture();
    const path = join(dir, "job.lock");
    const release = await acquireFileLock(path);
    await writeFile(path, "replacement-owner");
    await release();
    expect(await readFile(path, "utf8")).toBe("replacement-owner");
  });

  it("waits for a live holder to release before granting the queued acquisition", async () => {
    const dir = await fixture();
    const path = join(dir, "job.lock");
    const firstRelease = await acquireFileLock(path);
    const waiting = acquireFileLock(path, { waitMs: 500 });
    await new Promise((resolve) => setTimeout(resolve, 75));
    await firstRelease();
    const secondRelease = await waiting;
    expect(await readFile(path, "utf8")).toMatch(new RegExp(`^${process.pid}:\\d+:`));
    await secondRelease();
  });
});

describe("run.ts focused normalization and failure-classification branches", () => {
  it("normalizes legacy and malformed node values to stable defaults", () => {
    expect(normalizeNodeRec(undefined, "n", "/project")).toMatchObject({
      status: "waiting", kind: "agent", workspace: "main", workspaceDir: "/project", attempt: 0,
      conversationStarted: false, isolation: "host", inputsMerged: false, route: null, loopPasses: {},
    });
    expect(normalizeNodeRec({ status: "done", conversationId: 7, kind: "condition", route: "yes", branch: "b" }, "n", "/p"))
      .toMatchObject({ attempt: 1, conversationStarted: true, route: "yes", inputsMerged: true, workspaceDir: "/p" });
    expect(normalizeNodeRec({ status: "running", kind: "not-a-kind" as never, route: "ignored" }, "n"))
      .toMatchObject({ kind: "agent", attempt: 1, route: null, isolation: "host" });
    // Worker fields are additive: old docs read as local with no re-queues.
    expect(normalizeNodeRec(undefined, "n", "/project").workerRequeues).toBe(0);
    expect(normalizeNodeRec({ workerRequeues: 2 } as never, "n", "/project").workerRequeues).toBe(2);
  });

  it("distinguishes transient transport errors from fatal configuration and unrelated failures", () => {
    expect(classifyModelFailure(undefined, "ECONNRESET")).toBe("ECONNRESET");
    expect(classifyModelFailure("model_error", "HTTP 503 service unavailable")).toBe("HTTP 503 service unavailable");
    expect(classifyModelFailure("model_error", "invalid API key (401)")).toBeNull();
    expect(classifyModelFailure("aborted", "run paused by user")).toBeNull();
    expect(classifyModelFailure(undefined, undefined)).toBeNull();
  });
});
