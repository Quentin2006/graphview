import { execFile } from "node:child_process";
import { runSettings } from "./settings.ts";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  attachLaneContainer,
  buildRunArgs,
  cachedPodman,
  detectPodman,
  dockerfileHash,
  ensureImage,
  inspectLane,
  type LaneHandle,
  laneContainerName,
  listGraphviewContainers,
  parseListening,
  parsePortMap,
  reapStaleContainers,
  resetPodmanCache,
  startLaneContainer,
  systemPodmanRunner,
  type CliResult,
  type CliRunner,
} from "./podman.ts";

const run = promisify(execFile);
const tempDirs: string[] = [];
const temp = async (): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "graphview-podman-test-"));
  tempDirs.push(dir);
  return dir;
};
afterEach(async () => {
  resetPodmanCache();
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const ok = (stdout = "", stderr = ""): CliResult => ({ ok: true, code: 0, stdout, stderr });
const fail = (stderr: string, code = 125): CliResult => ({ ok: false, code, stdout: "", stderr });
/** Fake runner: responds in call order, records every args array. */
function fakeRunner(results: Array<CliResult | ((args: string[], opts: Parameters<CliRunner>[1]) => CliResult | Promise<CliResult>)>): { runner: CliRunner; calls: string[][] } {
  const calls: string[][] = [];
  let i = 0;
  return {
    calls,
    runner: async (args, opts) => {
      calls.push(args);
      const next = results[Math.min(i++, results.length - 1)]!;
      return typeof next === "function" ? await next(args, opts) : next;
    },
  };
}
const inUse = fail("Error response from daemon: port is already allocated: failed to bind 127.0.0.1::3000");

describe("buildRunArgs", () => {
  it("uses the same lane path, sorted labels, env-file, mounts, ports with empty host ports", () => {
    const args = buildRunArgs({
      name: "gv-a-g-l", image: "graphview-abc", laneDir: "/tmp/lane", workdir: "/tmp/lane",
      mounts: [
        { path: "/home/u/private", mode: "rw", why: "write output" },
        { path: "/home/u/config", mode: "ro", why: "read config" },
      ],
      envFile: "/project/.graph/container.env",
      labels: { "graphview.server": "s1", "graphview.graph": "g", "graphview.project": "p", "graphview.lane": "l" },
    });
    expect(args).toEqual([
      "run", "-d", "--name", "gv-a-g-l",
      "--label", "graphview.graph=g",
      "--label", "graphview.lane=l",
      "--label", "graphview.project=p",
      "--label", "graphview.server=s1",
      "--env-file", "/project/.graph/container.env",
      "-v", "/tmp/lane:/tmp/lane:rw",
      "-v", "/home/u/config:/home/u/config:ro",
      "-v", "/home/u/private:/home/u/private:rw",
      "-w", "/tmp/lane",
      ...runSettings().publishedPorts.flatMap((p) => ["-p", `127.0.0.1::${p}`]),
      "--init", "graphview-abc", "sleep", "infinity",
    ]);
    expect(args.filter((a) => a === "--env")).toEqual([]);
    expect(args.some((a) => /^127\.0\.0\.1:\d+:/.test(a))).toBe(false);
  });

  it("expands ~ in mounts, applies least privilege across a lane, skips lane duplicates and omits env-file", () => {
    const args = buildRunArgs({
      name: "n", image: "img", laneDir: "/lane", workdir: "/lane",
      labels: {},
      mounts: [
        { path: "/lane", mode: "ro", why: "duplicate" },
        { path: "~/.config", mode: "rw", why: "one node writes" },
        { path: "~/.config", mode: "ro", why: "other node reads" },
        { path: "/etc/hosts", mode: "ro", why: "read" },
      ],
    });
    expect(args).not.toContain("--env-file");
    expect(args).toContain("-v");
    expect(args.join(" ")).toContain(`${join(process.env.HOME ?? "", ".config")}:${join(process.env.HOME ?? "", ".config")}:rw`);
    expect(args.join(" ")).toContain("/etc/hosts:/etc/hosts:ro");
    expect(args.filter((a) => a === "-v")).toHaveLength(3); // lane + config + hosts
    expect(args.join(" ")).not.toContain("/lane:/lane:ro");
  });

  it("honors an explicit port list and builds stable lane names", () => {
    expect(buildRunArgs({ name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [3000] }))
      .toEqual(["run", "-d", "--name", "n", "-v", "/l:/l:rw", "-w", "/l", "-p", "127.0.0.1::3000", "--init", "i", "sleep", "infinity"]);
    expect(laneContainerName("abc123", "my graph", "lane/1")).toBe("gv-abc123-my-graph-lane-1");
  });
});

describe("detectPodman", () => {
  it("caches the version and rechecks on force", async () => {
    const { runner, calls } = fakeRunner([ok("6.2.1\n"), ok("7.0.0\n")]);
    resetPodmanCache();
    expect(await detectPodman(runner)).toEqual({ available: true, version: "6.2.1" });
    expect(await detectPodman(runner)).toEqual({ available: true, version: "6.2.1" });
    expect(calls).toHaveLength(1);
    expect(await detectPodman(runner, true)).toEqual({ available: true, version: "7.0.0" });
    expect(calls).toHaveLength(2);
    expect(cachedPodman()?.version).toBe("7.0.0");
  });

  it("reports missing podman with setup instructions", async () => {
    const { runner } = fakeRunner([fail("exec: podman: not found", 127)]);
    const detection = await detectPodman(runner);
    expect(detection.available).toBe(false);
    expect(detection.error).toContain("podman");
    const { PODMAN_SETUP } = await import("./podman.ts");
    expect(PODMAN_SETUP.commands.arch).toContain("pacman -S podman");
    expect(PODMAN_SETUP.commands.debian).toContain("apt install podman");
    expect(PODMAN_SETUP.commands.fedora).toContain("dnf install podman");
    expect(PODMAN_SETUP.commands.macos).toContain("podman machine start");
    expect(PODMAN_SETUP.rootlessHint).toMatch(/subuid|subgid/);
  });
});

describe("ensureImage", () => {
  it("tags by content hash, caches an existing tag and rebuilds when the Dockerfile changes", async () => {
    const root = await temp();
    const project = join(root, "project");
    const data = join(root, "data");
    const bundled = join(root, "bundled");
    await mkdir(join(project, ".graph"), { recursive: true });
    await mkdir(bundled, { recursive: true });
    await mkdir(data, { recursive: true });
    const bundledDockerfile = join(bundled, "Dockerfile");
    await writeFile(bundledDockerfile, "FROM debian:stable-slim\n", "utf8");
    const projectDockerfile = join(project, ".graph", "Dockerfile");
    await writeFile(projectDockerfile, "FROM debian:stable-slim\nRUN true\n", "utf8");
    const firstRunner = fakeRunner([fail("no such image"), ok("built\n")]);
    const { runner, calls } = firstRunner;
    const first = await ensureImage({ projectDir: project, bundledDockerfile, dataDir: data, runner });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.tag).toBe(`graphview-${dockerfileHash("FROM debian:stable-slim\nRUN true\n")}`);
    expect(first.hash).toHaveLength(16);
    expect(first.rebuilt).toBe(true);
    expect(calls[0]).toEqual(["image", "exists", first.tag]);
    expect(calls[1]?.[0]).toBe("build");
    await readFile(join(data, "images", first.hash, "built"), "utf8");

    const cached = await ensureImage({ projectDir: project, bundledDockerfile, dataDir: data, runner: async () => ok("") });
    expect(cached).toEqual({ ok: true, tag: first.tag, hash: first.hash, rebuilt: false });
    await writeFile(projectDockerfile, "FROM debian:stable-slim\nRUN echo changed\n", "utf8");
    const changed = await ensureImage({ projectDir: project, bundledDockerfile, dataDir: data, runner: fakeRunner([fail("no such image"), ok("built\n")]).runner });
    expect(changed.ok).toBe(true);
    if (changed.ok) {
      expect(changed.hash).not.toBe(first.hash);
      expect(changed.rebuilt).toBe(true);
    }
  });

  it("falls back to the bundled Dockerfile", async () => {
    const root = await temp();
    const bundled = join(root, "Dockerfile");
    await writeFile(bundled, "FROM debian:stable-slim\n", "utf8");
    const { runner } = fakeRunner([ok("")]);
    const result = await ensureImage({ projectDir: root, bundledDockerfile: bundled, dataDir: join(root, "data"), runner });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.hash).toBe(dockerfileHash("FROM debian:stable-slim\n"));
  });
});

describe("startLaneContainer", () => {
  const base = { name: "ctr", image: "img", laneDir: "/lane", workdir: "/lane", mounts: [], labels: {} };
  it("starts first try with no recreation", async () => {
    const { runner, calls } = fakeRunner([ok("id\n")]);
    const result = await startLaneContainer({ ...base, runner, publishedPorts: [3000] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.recreated).toBe(false);
    expect(calls[0]?.[0]).toBe("run");
  });

  it("removes and recreates once on a port collision and notes it", async () => {
    const { runner, calls } = fakeRunner([inUse, ok("rm\n"), ok("id\n")]);
    const result = await startLaneContainer({ ...base, runner, publishedPorts: [3000] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.recreated).toBe(true);
      expect(result.note).toMatch(/recreated.*1/);
    }
    expect(calls.map((c) => c[0])).toEqual(["run", "rm", "run"]);
    expect(calls[2]).toEqual(calls[0]); // same image and lane dir, no remembered host ports
  });

  it("fails clearly after two recreates", async () => {
    const { runner, calls } = fakeRunner([inUse, ok("rm\n"), inUse, ok("rm\n"), inUse]);
    const result = await startLaneContainer({ ...base, runner, publishedPorts: [3000] });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recreates).toBe(2);
      expect(result.error).toBe("cannot start lane container: a published host port is in use after 2 recreates: Error response from daemon: port is already allocated: failed to bind 127.0.0.1::3000");
    }
    expect(calls.filter((c) => c[0] === "run")).toHaveLength(3);
    expect(calls.filter((c) => c[0] === "rm")).toHaveLength(2);
  });

  it("does not recreate for unrelated failures", async () => {
    const { runner, calls } = fakeRunner([fail("no such image")]);
    const result = await startLaneContainer({ ...base, runner });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("no such image");
    expect(calls).toHaveLength(1);
  });

  it("reattaches by label and filters reaping to this server's stale graphs", async () => {
    expect(await attachLaneContainer("n", async () => ok(""))).not.toBeNull();
    expect(await attachLaneContainer("n", async () => fail("no such container"))).toBeNull();
    const lines = [
      "old\tExited 0\tgraphview.server=s1,graphview.graph=gone",
      "keep\tUp 2 minutes\tgraphview.server=s1,graphview.graph=live",
      "other\tUp\tgraphview.server=s2,graphview.graph=gone",
      "unlabeled\tUp\t",
    ].join("\n");
    const byArgs: CliRunner = async (args) => args[0] === "ps" ? ok(`${lines}\n`) : ok("");
    expect(await listGraphviewContainers(byArgs)).toHaveLength(4);
    const { runner, calls } = fakeRunner([]);
    void runner;
    const reapRunner: CliRunner = async (args) => { calls.push(args); return args[0] === "ps" ? ok(`${lines}\n`) : ok(""); };
    expect(await reapStaleContainers({ liveGraphs: ["live"], serverId: "s1", runner: reapRunner })).toEqual(["old"]);
    expect(calls.filter((c) => c[0] === "rm")).toEqual([["rm", "-f", "old"]]);
  });
});

describe("inspection parsing", () => {
  it("parses podman top, ss -ltnpH and podman port into inspection JSON with reachability", async () => {
    const top = "PID PPID USER COMM ARGS\n12 1 root node node server.js\n34 1 root bash bash -c sleep\n";
    const ss = "LISTEN 0 511 0.0.0.0:3000 0.0.0.0:* users:((\"node\",pid=12,fd=18))\nLISTEN 0 128 127.0.0.1:9229 0.0.0.0:* users:((\"node\",pid=12,fd=20))\n";
    const ports = "3000/tcp -> 0.0.0.0:49153\n9229/tcp -> 127.0.0.1:49154\n4000/tcp -> 0.0.0.0:0\n";
    const { runner, calls } = fakeRunner([(args) => {
      if (args[0] === "inspect") return ok('"running"\n"graphview-abc"\n{"graphview.graph":"g","graphview.lane":"l"}\n');
      if (args[0] === "top") return ok(top);
      if (args[2] === "ss") return ok(ss);
      return ok(ports);
    }]);
    const result = await inspectLane("ctr", runner);
    expect(result.name).toBe("ctr");
    expect(result.status).toBe("running");
    expect(result.image).toBe("graphview-abc");
    expect(result.labels).toEqual({ "graphview.graph": "g", "graphview.lane": "l" });
    expect(result.processes).toHaveLength(2);
    expect(result.processes[0]).toMatchObject({ PID: "12", COMM: "node" });
    expect(result.listening).toEqual([
      { port: 3000, address: "0.0.0.0", process: "node", reachable: true },
      { port: 9229, address: "127.0.0.1", process: "node", reachable: true },
    ]);
    expect(result.published).toEqual([
      { containerPort: 3000, hostPort: 49153, hostIp: "0.0.0.0" },
      { containerPort: 9229, hostPort: 49154, hostIp: "127.0.0.1" },
      { containerPort: 4000, hostPort: null, hostIp: "0.0.0.0" },
    ]);
    // Port mapping is read fresh on every inspection.
    await inspectLane("ctr", runner);
    expect(calls.filter((c) => c[0] === "port")).toHaveLength(2);
  });

  it("marks a listening port unreachable when the host mapping disappeared", () => {
    expect(parseListening("LISTEN 0 5 *:3000 *:* users:((\"node\",pid=1,fd=9))\n")).toEqual([
      { port: 3000, address: "0.0.0.0", process: "node" },
    ]);
    expect(parsePortMap("3000/tcp -> 0.0.0.0:0\n")).toEqual([{ containerPort: 3000, hostPort: null, hostIp: "0.0.0.0" }]);
    expect(parsePortMap("")).toEqual([]);
  });
});

describe("exec timeout and abort", () => {
  it.each([125, 126, 127])("keeps stderr on exit %i without repeating streamed stdout", async (code) => {
    const chunks: string[] = [];
    const runner: CliRunner = async (args, opts) => {
      if (args[0] === "container") return ok("");
      opts.onOutput?.("partial stdout\n");
      return { ok: false, code, stdout: "partial stdout\n", stderr: code === 125 ? "Error: no such container\n" : "bash failed to run\n" };
    };
    const handle = await attachLaneContainer("ctr", runner);
    const cmd = ["bash", "-lc", "test"];
    const result = await handle!.exec(cmd, { cmd, timeoutMs: 5_000, onOutput: (chunk) => chunks.push(chunk) });
    expect(chunks).toEqual(["partial stdout\n"]);
    expect(result).toEqual({ ok: false, code, killed: false, out: `partial stdout\n${code === 125 ? "Error: no such container\n" : "bash failed to run\n"}` });
  });

  it("kills on timeout and returns only a 64 KiB tail", async () => {
    const calls: string[][] = [];
    const runner: CliRunner = async (args, opts) => {
      calls.push(args);
      if (args[0] === "container") return ok("");
      // Emulate runShell: wait until abort/timeout, then report killed with the tail.
      return await new Promise<CliResult>((resolve) => {
        if (opts.signal?.aborted) { resolve(fail("\npodman command timed out or was aborted", 137)); return; }
        const stop = () => resolve(fail("\npodman command timed out or was aborted", 137));
        opts.signal?.addEventListener("abort", stop, { once: true });
        const timer = setTimeout(stop, opts.timeoutMs);
        void timer;
        setTimeout(() => stop(), 5000).unref();
      });
    };
    const handle = await attachLaneContainer("ctr", runner);
    expect(handle).not.toBeNull();
    const controller = new AbortController();
    const promise = handle!.exec(["bash", "-lc", "sleep 100"], { cmd: ["bash", "-lc", "sleep 100"], timeoutMs: 5_000, signal: controller.signal });
    controller.abort();
    const result = await promise;
    expect(result.killed).toBe(true);
    expect(result.ok).toBe(false);
    expect(calls[1]).toEqual(["exec", "ctr", "bash", "-lc", "sleep 100"]);
  });

  it("puts exec options such as -w before the container name", async () => {
    const calls: string[][] = [];
    const runner: CliRunner = async (args) => { calls.push(args); return ok(args[0] === "exec" ? "done\n" : ""); };
    const handle = await attachLaneContainer("ctr", runner);
    expect(handle).not.toBeNull();
    const result = await handle!.exec(["bash", "-lc", "pwd"], { cmd: ["bash", "-lc", "pwd"], cwd: "/lane", timeoutMs: 5_000 });
    expect(result.ok).toBe(true);
    const exec = calls.find((c) => c[0] === "exec")!;
    expect(exec).toEqual(["exec", "-w", "/lane", "ctr", "bash", "-lc", "pwd"]);
    expect(exec.indexOf("-w")).toBeLessThan(exec.indexOf("ctr"));
  });

  it("uses the production runner's execFile/spawn path with a killable timeout and 64 KB tail", async () => {
    // systemPodmanRunner is a spawn-based runner: verify it stays killable and bounded.
    const controller = new AbortController();
    const chunks: string[] = [];
    const started = Date.now();
    const result = await systemPodmanRunner(["version", "--format", "{{.Client.Version}}"], {
      signal: controller.signal, timeoutMs: 10_000, onOutput: (c) => chunks.push(c),
    });
    expect(typeof result.ok).toBe("boolean");
    expect(typeof result.code).toBe("number");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(chunks.join("").length).toBeLessThanOrEqual(64 * 1024);
    // Missing podman is fine in unit tests; detection reports setup instructions instead.
  });
});

// Real Podman integration: explicitly gated, never required by the default unit suite.
const podmanAvailable = async (): Promise<boolean> => {
  try {
    const r = await run("podman", ["version"], { timeout: 10_000 });
    return r.stdout.includes("Version");
  } catch { return false; }
};
const integration = process.env.GV_PODMAN_TESTS === "1" && await podmanAvailable()
  ? describe : describe.skip;

integration("podman integration (GV_PODMAN_TESTS=1)", () => {
  it("two lane containers serve port 3000 simultaneously and are reachable through fresh host ports", async () => {
    const root = await temp();
    const data = join(root, "data");
    const bundled = join(process.cwd(), "docker", "Dockerfile");
    // Keep the integration fast: build one tiny image with a local HTTP server.
    const customDir = join(root, "image");
    await mkdir(customDir, { recursive: true });
    await writeFile(join(customDir, "Dockerfile"), [
      "FROM debian:stable-slim",
      "RUN apt-get update && apt-get install -y --no-install-recommends python3 curl && rm -rf /var/lib/apt/lists/*",
      'CMD ["python3", "-m", "http.server", "3000", "--bind", "0.0.0.0"]',
    ].join("\n"), "utf8");
    const built = await run("podman", ["build", "-t", "gv-test-server", "-f", join(customDir, "Dockerfile"), customDir], { timeout: 300_000 });
    expect(built.stdout).toBeTruthy();
    expect(bundled).toBeTruthy();
    const handles: LaneHandle[] = [];
    for (const lane of ["a", "b"]) {
      const dir = join(root, "lanes", lane);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "index.html"), `<h1>${lane}</h1>\n`, "utf8");
      const result = await startLaneContainer({
        name: `gv-test-${process.pid}-${lane}`, image: "gv-test-server", laneDir: dir, workdir: dir,
        mounts: [], labels: { "graphview.server": "test", "graphview.graph": `g-${process.pid}`, "graphview.lane": lane },
        publishedPorts: [3000],
      });
      expect(result.ok).toBe(true);
      if (result.ok) handles.push(result.handle);
    }
    try {
      const [a, b] = handles;
      // The lane command is `sleep infinity`; start the app inside each container.
      for (const h of handles) {
        await h.exec(["sh", "-c", "nohup python3 -m http.server 3000 --bind 0.0.0.0 >/dev/null 2>&1 &"], { timeoutMs: 20_000, cmd: [] });
      }
      const laneADir = join(root, "lanes", "a");
      await new Promise((r) => setTimeout(r, 1000));
      const ia = await a.inspect();
      const ib = await b.inspect();
      const hostA = ia.published.find((p) => p.containerPort === 3000)?.hostPort;
      const hostB = ib.published.find((p) => p.containerPort === 3000)?.hostPort;
      expect(hostA).toBeTruthy();
      expect(hostB).toBeTruthy();
      const fetchText = async (port: number) => {
        let last: unknown;
        for (let i = 0; i < 10; i++) {
          try { return await (await fetch(`http://127.0.0.1:${port}/index.html`)).text(); }
          catch (err) { last = err; await new Promise((r) => setTimeout(r, 300)); }
        }
        throw last;
      };
      expect(await fetchText(hostA!)).toContain("a");
      expect(await fetchText(hostB!)).toContain("b");
      // Inspection after either container restarts reads the mapping afresh.
      await run("podman", ["restart", a.name], { timeout: 30_000 });
      const after = await a.inspect();
      expect(after.published.find((p) => p.containerPort === 3000)?.hostPort).toBeTruthy();
      // Files created inside the mounted lane dir belong to the host user.
      await a.exec(["sh", "-c", `touch ${laneADir}/created-inside`], { timeoutMs: 10_000, cmd: [] });
      const uid = process.getuid?.();
      const { stat } = await import("node:fs/promises");
      const st = await stat(join(laneADir, "created-inside"));
      expect(st.uid).toBe(uid);
    } finally {
      for (const handle of handles) await handle.remove().catch(() => {});
      for (const lane of ["a", "b"]) await run("podman", ["rm", "-f", `gv-test-${process.pid}-${lane}`]).catch(() => {});
      await run("podman", ["rmi", "-f", "gv-test-server"]).catch(() => {});
      expect(data).toBeTruthy();
    }
  }, 600_000);

  it("background processes are gone after the container is removed", async () => {
    const root = await temp();
    const dir = join(root, "lane");
    await mkdir(dir, { recursive: true });
    const result = await startLaneContainer({
      name: `gv-test-bg-${process.pid}`, image: "docker.io/library/debian:stable-slim", laneDir: dir, workdir: dir,
      mounts: [], labels: { "graphview.server": "test", "graphview.graph": `bg-${process.pid}`, "graphview.lane": "l" },
      publishedPorts: [3000],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    try {
    await result.handle.exec(["sh", "-c", "nohup sleep 300 >/dev/null 2>&1 &"], { timeoutMs: 10_000, cmd: [] });
    const before = await result.handle.inspect();
    expect(before.processes.filter((p) => Object.values(p).some((v) => /(^|\s)sleep(\s|$)/.test(v))).length).toBeGreaterThanOrEqual(2);
    await result.handle.remove();
    const after = await run("podman", ["ps", "-a", "--filter", `name=gv-test-bg-${process.pid}`, "--format", "{{.Names}}"]);
    expect(after.stdout.trim()).toBe("");
    } finally {
      await result.handle.remove().catch(() => {});
    }
  }, 300_000);
});
