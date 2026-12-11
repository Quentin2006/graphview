import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import {
  WorkerRpc, channelTransport, connectWorker, memoryTransportPair, probeWorker, sourceVersion, sshArgs, systemSshSpawn, workerSource,
  type SshChannel, type SshRunner, type SshSpawn,
} from "./worker.ts";

const tick = () => new Promise((r) => setTimeout(r, 0));

function fakeChannel(onLine: (line: string, reply: (line: string) => void) => void): SshChannel {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exits: Array<(code: number | null) => void> = [];
  let buffer = "";
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl >= 0; nl = buffer.indexOf("\n")) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      onLine(line, (reply) => stdout.write(reply + "\n"));
    }
  });
  return {
    stdin, stdout, stderr,
    kill: () => { for (const cb of exits) cb(0); },
    onExit: (cb) => exits.push(cb),
  };
}

describe("WorkerRpc", () => {
  it("matches responses to requests over an in-memory transport", async () => {
    const [server, peer] = memoryTransportPair();
    const rpc = new WorkerRpc(server);
    peer.onLine((line) => {
      const req = JSON.parse(line) as { id: string; method: string };
      peer.send(JSON.stringify({ id: req.id, ok: true, result: req.method }));
    });
    await expect(rpc.request("ping")).resolves.toBe("ping");
    rpc.close();
  });

  it("puts the epoch on the wire only when one is given", async () => {
    const [server, peer] = memoryTransportPair();
    const lines: Array<Record<string, unknown>> = [];
    peer.onLine((line) => {
      const req = JSON.parse(line) as Record<string, unknown>;
      lines.push(req);
      peer.send(JSON.stringify({ id: req.id, ok: true, result: null }));
    });
    const rpc = new WorkerRpc(server);
    await rpc.request("exec", { container: "c", argv: ["x"] }, { epoch: 7 });
    await rpc.request("ping");
    expect(lines[0]).toMatchObject({ method: "exec", epoch: 7 });
    expect(lines[1]).not.toHaveProperty("epoch");
    rpc.close();
  });

  it("forwards output frames to the caller", async () => {
    const [server, peer] = memoryTransportPair();
    const rpc = new WorkerRpc(server);
    peer.onLine((line) => {
      const req = JSON.parse(line) as { id: string };
      peer.send(JSON.stringify({ id: req.id, type: "output", stream: "stdout", chunk: "hel" }));
      peer.send(JSON.stringify({ id: req.id, type: "output", stream: "stderr", chunk: "err" }));
      peer.send(JSON.stringify({ id: req.id, ok: true, result: { ok: true, code: 0, killed: false } }));
    });
    const chunks: string[] = [];
    await rpc.request("exec", { container: "c", argv: ["x"] }, { onOutput: (chunk, stream) => chunks.push(`${stream}:${chunk}`) });
    expect(chunks).toEqual(["stdout:hel", "stderr:err"]);
    rpc.close();
  });

  it("times out, sends abort, and rejects the request", async () => {
    const [server, peer] = memoryTransportPair();
    const seen: Array<{ method: string }> = [];
    peer.onLine((line) => seen.push(JSON.parse(line) as { method: string }));
    const rpc = new WorkerRpc(server);
    await expect(rpc.request("ping", undefined, { timeoutMs: 10 })).rejects.toThrow(/timed out/);
    await tick();
    expect(seen.map((s) => s.method)).toEqual(["ping", "abort"]);
    rpc.close();
  });

  it("forwards an abort signal but lets the worker's final response settle the request", async () => {
    const [server, peer] = memoryTransportPair();
    const seen: Array<{ id: string; method: string }> = [];
    peer.onLine((line) => seen.push(JSON.parse(line) as { id: string; method: string }));
    const rpc = new WorkerRpc(server);
    const abort = new AbortController();
    const pending = rpc.request("exec", { container: "c", argv: ["x"] }, { signal: abort.signal, timeoutMs: 0 });
    abort.abort();
    await tick();
    expect(seen.map((s) => s.method)).toEqual(["exec", "abort"]);
    const id = seen[0]!.id;
    peer.send(JSON.stringify({ id, ok: true, result: { ok: false, code: 143, killed: true } }));
    await expect(pending).resolves.toEqual({ ok: false, code: 143, killed: true });
    rpc.close();
  });

  it("ignores the abort response so it cannot settle the original request", async () => {
    const [server, peer] = memoryTransportPair();
    const lines: Array<{ id: string; method: string; params?: unknown }> = [];
    peer.onLine((line) => lines.push(JSON.parse(line) as { id: string; method: string; params?: unknown }));
    const rpc = new WorkerRpc(server);
    const abort = new AbortController();
    let settled = false;
    const pending = rpc.request("exec", { container: "c", argv: ["x"] }, { signal: abort.signal, timeoutMs: 0 });
    void pending.then(() => { settled = true; }, () => { settled = true; });
    abort.abort();
    await tick();
    expect(lines.map((l) => l.method)).toEqual(["exec", "abort"]);
    const exec = lines[0]!;
    const abortFrame = lines[1]!;
    expect(abortFrame.id).not.toBe(exec.id);
    expect(abortFrame.params).toEqual({ id: exec.id });
    peer.send(JSON.stringify({ id: abortFrame.id, ok: true, result: { aborted: true } }));
    await tick();
    expect(settled).toBe(false);
    peer.send(JSON.stringify({ id: exec.id, ok: true, result: { ok: true, code: 0, killed: true } }));
    await expect(pending).resolves.toEqual({ ok: true, code: 0, killed: true });
    rpc.close();
  });

  it("rejects an already-aborted request without sending anything", async () => {
    const [server, peer] = memoryTransportPair();
    const lines: string[] = [];
    peer.onLine((line) => lines.push(line));
    const rpc = new WorkerRpc(server);
    const abort = new AbortController();
    abort.abort();
    await expect(rpc.request("exec", { container: "c", argv: ["x"] }, { signal: abort.signal })).rejects.toThrow(/aborted/);
    await tick();
    expect(lines).toEqual([]);
    rpc.close();
  });

  it("rejects everything pending when the channel closes", async () => {
    const [server] = memoryTransportPair();
    const rpc = new WorkerRpc(server);
    const pending = rpc.request("ping", undefined, { timeoutMs: 0 });
    rpc.close();
    await expect(pending).rejects.toThrow(/closed/);
    await expect(rpc.request("ping")).rejects.toThrow(/closed/);
  });
});

describe("ssh argv and worker source", () => {
  it("passes the destination as one element and refuses injection shapes", () => {
    expect(sshArgs("user@host", "true")).toEqual(["-T", "-a", "-o", "BatchMode=yes", "user@host", "true"]);
    expect(sshArgs("host", "true")[4]).toBe("host");
    for (const bad of ["-oProxyCommand=x", "host name", "user@host; rm -rf /", ""]) expect(() => sshArgs(bad, "true")).toThrow();
  });

  it("surfaces a spawn failure as a channel close instead of an unhandled error", async () => {
    const path = process.env.PATH;
    process.env.PATH = "/nonexistent";
    try {
      const transport = channelTransport(systemSshSpawn(["-T", "host", "true"]));
      const reason = await new Promise<string | undefined>((resolve) => transport.onClose(resolve));
      expect(reason).toMatch(/ssh failed/);
    } finally {
      process.env.PATH = path;
    }
  });

  it("reads and hashes the self-contained worker artifact", async () => {
    const source = await workerSource();
    expect(sourceVersion(source)).toMatch(/^[a-f0-9]{64}$/);
    expect(sourceVersion(source)).toBe(sourceVersion(source));
    // Runtime imports must be node: builtins only; app imports are type-only (erased).
    const imports = source.split("\n").filter((l) => /^import /.test(l));
    for (const line of imports) expect(/from "node:/.test(line) || /^import type /.test(line), line).toBe(true);
  });
});

describe("connectWorker", () => {
  const hello = (id: string, version: string, protocol = 1) => JSON.stringify({
    id, ok: true, result: { version, protocol, node: "v22", git: "git version", podman: null, root: "/home/user/.local/share/graphview/workers", uid: 1000 },
  });

  it("installs, handshakes, and reinstalls exactly once on a version mismatch", async () => {
    const expected = sourceVersion(await workerSource());
    const installs: string[] = [];
    const ssh: SshRunner = async (_args, opts = {}) => {
      installs.push(opts.input ?? "");
      return { ok: true, code: 0, stdout: "", stderr: "" };
    };
    const versions = ["old-version", expected];
    let channels = 0;
    const spawnChannel: SshSpawn = () => {
      channels++;
      return fakeChannel((line, reply) => {
        const req = JSON.parse(line) as { id: string; method: string };
        if (req.method === "hello") reply(hello(req.id, versions.shift()!));
      });
    };
    const conn = await connectWorker({ dest: "user@host", ssh, spawnChannel });
    expect(conn.hello.version).toBe(expected);
    expect(installs.length).toBe(2);
    expect(installs[0]).toContain("export async function dispatch");
    expect(channels).toBe(2);
    conn.close();
  });

  it("does not reinstall when the worker already matches", async () => {
    const expected = sourceVersion(await workerSource());
    let installs = 0;
    const ssh: SshRunner = async () => { installs++; return { ok: true, code: 0, stdout: "", stderr: "" }; };
    const spawnChannel: SshSpawn = () => fakeChannel((line, reply) => {
      const req = JSON.parse(line) as { id: string; method: string };
      if (req.method === "hello") reply(hello(req.id, expected));
    });
    const conn = await connectWorker({ dest: "host", ssh, spawnChannel });
    expect(installs).toBe(1);
    conn.close();
  });

  it("reports an install failure verbatim", async () => {
    const ssh: SshRunner = async () => ({ ok: false, code: 255, stdout: "", stderr: "ssh: connect to host host port 22: Connection refused" });
    await expect(connectWorker({ dest: "host", ssh, spawnChannel: () => { throw new Error("must not spawn"); } }))
      .rejects.toThrow(/Connection refused/);
  });
});

describe("probeWorker", () => {
  it("returns hello fields on success and an error string on failure", async () => {
    const expected = sourceVersion(await workerSource());
    const ssh: SshRunner = async () => ({ ok: true, code: 0, stdout: "", stderr: "" });
    const spawnChannel: SshSpawn = () => fakeChannel((line, reply) => {
      const req = JSON.parse(line) as { id: string; method: string };
      if (req.method === "hello") reply(JSON.stringify({ id: req.id, ok: true, result: { version: expected, protocol: 1, node: "v22", git: null, podman: "podman version 5", root: "/r", uid: 1 } }));
    });
    await expect(probeWorker({ dest: "host", ssh, spawnChannel })).resolves.toMatchObject({ ok: true, podman: "podman version 5", uid: 1 });

    const failing: SshRunner = async () => ({ ok: false, code: 255, stdout: "", stderr: "no route to host" });
    await expect(probeWorker({ dest: "host", ssh: failing, spawnChannel: () => { throw new Error("must not spawn"); } }))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining("no route to host") });
  });
});
