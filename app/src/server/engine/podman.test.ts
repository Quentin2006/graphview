import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { runSettings, setRunSettings } from "./settings.ts";
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  attachLaneContainer,
  buildRunArgs,
  cachedPodman,
  cachedRuntime,
  canonicalMountPath,
  containerFingerprint,
  delegatedControllers,
  DOCKER_PROFILE,
  DOCKER_SETUP,
  detectPodman,
  detectRuntime,
  dockerfileHash,
  dockerUnavailableReason,
  ensureImage,
  inspectLane,
  type LaneHandle,
  laneContainerName,
  LANE_CAPABILITIES,
  listGraphviewContainers,
  makeSystemRunner,
  parseListening,
  parsePortMap,
  PODMAN_PROFILE,
  reapStaleContainers,
  remoteDockerHost,
  resetPodmanCache,
  resolveCanonicalMounts,
  resolveRuntime,
  runEphemeralCheck,
  runtimeProfile,
  setDelegatedCgroupControllers,
  startLaneContainer,
  systemPodmanRunner,
  type CliResult,
  type CliRunner,
} from "./podman.ts";
import { fakePodman } from "../testing/fakeruntime.ts";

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
// The caps depend on the host's cgroup delegation: pin full delegation for the unit suite.
beforeEach(() => setDelegatedCgroupControllers(new Set(["cpu", "memory", "pids"])));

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

/** The hardening + resource args every lane carries, from the current run settings. */
const laneLimits = (): string[] => {
  const run = runSettings();
  return [
    "--security-opt", "no-new-privileges", "--cap-drop", "ALL",
    ...LANE_CAPABILITIES.flatMap((c) => ["--cap-add", c]),
    ...(run.laneMemoryMb > 0 ? ["--memory", `${run.laneMemoryMb}m`] : []),
    ...(run.laneCpus > 0 ? ["--cpus", String(run.laneCpus)] : []),
    ...(run.lanePidsLimit > 0 ? ["--pids-limit", String(run.lanePidsLimit)] : []),
  ];
};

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
      "--label", "graphview.runtime=podman",
      "--label", "graphview.server=s1",
      "--env-file", "/project/.graph/container.env",
      "-v", "/tmp/lane:/tmp/lane:rw",
      "-v", "/home/u/config:/home/u/config:ro",
      "-v", "/home/u/private:/home/u/private:rw",
      "-w", "/tmp/lane",
      ...runSettings().publishedPorts.flatMap((p) => ["-p", `127.0.0.1::${p}`]),
      ...laneLimits(),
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
    // ~/.config may itself be a symlink; podman receives the canonical path.
    expect(args.join(" ")).toContain(`${canonicalMountPath("~/.config")}:${canonicalMountPath("~/.config")}:rw`);
    expect(args.join(" ")).toContain("/etc/hosts:/etc/hosts:ro");
    expect(args.filter((a) => a === "-v")).toHaveLength(3); // lane + config + hosts
    expect(args.join(" ")).not.toContain("/lane:/lane:ro");
  });

  it("hardens every lane and applies per-lane caps from run settings", () => {
    const base = { name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [] };
    const defaults = buildRunArgs(base).join(" ");
    expect(defaults).toContain("--security-opt no-new-privileges");
    expect(defaults).toContain("--cap-drop ALL");
    expect(defaults).not.toContain("--privileged");
    for (const cap of LANE_CAPABILITIES) expect(defaults).toContain(`--cap-add ${cap}`);
    expect(defaults).not.toContain("--cap-add NET_RAW");
    const defaultFingerprint = containerFingerprint(base);
    setRunSettings({ laneMemoryMb: 1024, laneCpus: 3, lanePidsLimit: 256 });
    try {
      const capped = buildRunArgs(base).join(" ");
      expect(capped).toContain("--memory 1024m");
      expect(capped).toContain("--cpus 3");
      expect(capped).toContain("--pids-limit 256");
      expect(containerFingerprint(base)).not.toBe(defaultFingerprint);
    } finally { setRunSettings(undefined); }
    setRunSettings({ laneMemoryMb: 0, laneCpus: 0, lanePidsLimit: 0 });
    try {
      const off = buildRunArgs(base).join(" ");
      expect(off).not.toContain("--memory");
      expect(off).not.toContain("--cpus");
      expect(off).not.toContain("--pids-limit");
    } finally { setRunSettings(undefined); }
  });

  it("skips a cap the host does not delegate, warning once about what was skipped", () => {
    const base = { name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [] };
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      setDelegatedCgroupControllers(new Set(["memory"]));
      const args = buildRunArgs(base).join(" ");
      expect(args).toContain("--memory 4096m");
      expect(args).not.toContain("--cpus");
      expect(args).not.toContain("--pids-limit");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toMatch(/--cpus \(cpu\), --pids-limit \(pids\)/);
      // One warning per process, not one per container.
      buildRunArgs(base);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it("passes no cap arguments when nothing is delegated", () => {
    setDelegatedCgroupControllers(new Set());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const args = buildRunArgs({ name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [] });
      expect(args).not.toContain("--memory");
      expect(args).not.toContain("--cpus");
      expect(args).not.toContain("--pids-limit");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it("treats a root-owned cgroup as not delegated, however many controllers it lists", async () => {
    const dir = await temp();
    await writeFile(join(dir, "cgroup.controllers"), "cpu memory pids\n");
    const uid = process.getuid?.();
    // Availability inherited from the parent is not delegation: another owner cannot hand it down.
    expect(delegatedControllers(dir, (uid ?? 0) + 1)).toBeUndefined();
    if (uid !== undefined) expect(delegatedControllers(dir, uid)).toEqual(new Set(["cpu", "memory", "pids"]));
    // The non-delegated path skips every cap with the usual warning.
    setDelegatedCgroupControllers(delegatedControllers(dir, (uid ?? 0) + 1) ?? new Set());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const args = buildRunArgs({ name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [] });
      expect(args).not.toContain("--memory");
      expect(args).not.toContain("--cpus");
      expect(args).not.toContain("--pids-limit");
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it("threads --network only when set, so default lane args are unchanged", () => {
    const base = { name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [] };
    expect(buildRunArgs({ ...base, network: "none" })).toContain("--network=none");
    expect(buildRunArgs(base).some((a) => a.startsWith("--network"))).toBe(false);
    expect(containerFingerprint({ ...base, network: "none" })).not.toBe(containerFingerprint(base));
  });

  it("honors an explicit port list and builds stable lane names", () => {
    expect(buildRunArgs({ name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [3000] }))
      .toEqual(["run", "-d", "--name", "n", "--label", "graphview.runtime=podman", "-v", "/l:/l:rw", "-w", "/l", "-p", "127.0.0.1::3000", ...laneLimits(), "--init", "i", "sleep", "infinity"]);
    expect(laneContainerName("abc123", "my graph", "lane/1")).toBe("gv-abc123-my-graph-lane-1");
  });
});

describe("containerFingerprint", () => {
  const input = { name: "n", image: "graphview-abc", laneDir: "/lane", workdir: "/lane", mounts: [], labels: {}, publishedPorts: [3000] };
  it("is stable for the same run args and changes with image, mounts, ports or env content", () => {
    const fp = containerFingerprint(input, "A=1\n");
    expect(fp).toBe(containerFingerprint({ ...input }, "A=1\n"));
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(containerFingerprint({ ...input, image: "graphview-xyz" }, "A=1\n")).not.toBe(fp);
    expect(containerFingerprint({ ...input, mounts: [{ path: "/x", mode: "ro", why: "w" }] }, "A=1\n")).not.toBe(fp);
    expect(containerFingerprint({ ...input, publishedPorts: [3001] }, "A=1\n")).not.toBe(fp);
    expect(containerFingerprint(input, "A=2\n")).not.toBe(fp);
    expect(containerFingerprint(input)).not.toBe(fp);
    expect(containerFingerprint(input, "")).not.toBe(containerFingerprint(input));
  });
});

describe("canonicalMountPath", () => {
  it("collapses //, . and .. lexically", () => {
    expect(canonicalMountPath("//etc")).toBe("/etc");
    expect(canonicalMountPath("/etc/./")).toBe("/etc");
    expect(canonicalMountPath("/tmp/../etc")).toBe("/etc");
    expect(canonicalMountPath("/")).toBe("/");
  });

  it("expands ~ against an injected home and resolves symlinked ancestors for missing tails", async () => {
    const root = await realpath(await temp());
    const home = join(root, "home");
    const target = join(home, "real");
    await mkdir(join(target, "sub"), { recursive: true });
    const alias = join(root, "alias");
    await symlink(target, alias);
    expect(canonicalMountPath("~/notes", home)).toBe(join(home, "notes"));
    expect(canonicalMountPath("~", home)).toBe(home);
    // Existing symlinked dir resolves to its target...
    expect(canonicalMountPath(join(alias, "sub"))).toBe(join(target, "sub"));
    // ...and a non-existent tail keeps the resolved ancestor's path.
    expect(canonicalMountPath(join(alias, "nope", "deep"))).toBe(join(target, "nope", "deep"));
  });
});

describe("resolveCanonicalMounts", () => {
  const m = (path: string, mode: "ro" | "rw" = "ro") => ({ path, mode, why: "test mount reason" });

  it("denies protected system dirs on the resolved path, however spelled", async () => {
    for (const path of ["//etc", "/etc/.", "/tmp/../etc", "/usr", "/home", "/bin", "~"]) {
      const r = resolveCanonicalMounts([m(path)], { home: "/nonexistent-gv-home" });
      expect(r.ok, path).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/refusing mount/);
    }
    // Symlink alias of a protected dir resolves onto it.
    const root = await temp();
    const alias = join(root, "etc-alias");
    await symlink("/etc", alias);
    const viaLink = resolveCanonicalMounts([m(alias)]);
    expect(viaLink.ok).toBe(false);
    if (!viaLink.ok) expect(viaLink.error).toContain("/etc");
    // Mirror of validate.ts: merely living inside a protected dir (and not the dir itself) is allowed.
    expect(resolveCanonicalMounts([m("/etc/hosts")]).ok).toBe(true);
    expect(resolveCanonicalMounts([m("/var/log/app")]).ok).toBe(true);
    // The home directory itself is denied, its children are not.
    const fakeHome = join(root, "fakehome");
    await mkdir(fakeHome);
    expect(resolveCanonicalMounts([m("~")], { home: fakeHome }).ok).toBe(false);
    expect(resolveCanonicalMounts([m("~/notes")], { home: fakeHome }).ok).toBe(true);
  });

  it("denies any mount inside protected home subtrees (ro or rw, also via symlink), allows near-miss names", async () => {
    const root = await realpath(await temp());
    const home = join(root, "home");
    await mkdir(join(home, ".ssh"), { recursive: true });
    const alias = join(root, "ssh-alias");
    await symlink(join(home, ".ssh"), alias);
    for (const path of ["~/.ssh", "~/.ssh/id_ed25519", alias, join(alias, "known_hosts")]) {
      for (const mode of ["ro", "rw"] as const) {
        const r = resolveCanonicalMounts([m(path, mode)], { home });
        expect(r.ok, `${path} ${mode}`).toBe(false);
        if (!r.ok) expect(r.error).toMatch(/protected directory/);
      }
    }
    expect(resolveCanonicalMounts([m("~/.aws", "rw")], { home }).ok).toBe(false);
    expect(resolveCanonicalMounts([m("~/.config/gh", "rw")], { home }).ok).toBe(false);
    expect(resolveCanonicalMounts([m("~/.config", "ro")], { home }).ok).toBe(false);
    // A parent of a protected home subtree exposes it too.
    expect(resolveCanonicalMounts([m("~/.local/share", "ro")], { home }).ok).toBe(false);
    expect(resolveCanonicalMounts([m("~/.local", "ro")], { home }).ok).toBe(false);
    expect(resolveCanonicalMounts([m("~/.ssh-backup", "rw")], { home }).ok).toBe(true);
  });

  it("denies mounts inside protected system subtrees, ro included", async () => {
    for (const path of ["/etc/ssh", "/etc/ssh/ssh_config", "/etc/shadow", "/etc/gshadow", "/etc/sudoers", "/etc/ssl", "/etc/ssl/private"])
      expect(resolveCanonicalMounts([m(path)]).ok, path).toBe(false);
    // Siblings of a protected subtree stay allowed.
    expect(resolveCanonicalMounts([m("/etc/hosts")]).ok).toBe(true);
  });

  it("denies /run and its children (D-Bus, Wayland, keyring, podman state), including via /var/run", async () => {
    const uid = String(process.getuid?.() ?? 1000);
    const paths = ["/run", `/run/user/${uid}`, `/run/user/${uid}/bus`, `/var/run/user/${uid}`, "/var/run"];
    for (const path of paths) {
      for (const mode of ["ro", "rw"] as const) {
        const r = resolveCanonicalMounts([m(path, mode)]);
        expect(r.ok, `${path} ${mode}`).toBe(false);
        if (!r.ok) expect(r.error).toMatch(/protected directory/);
      }
    }
    // A /tmp path that merely contains "run" is not a /run child.
    expect(resolveCanonicalMounts([m("/tmp/run-notes")]).ok).toBe(true);
  });

  it("denies Graphview's config directory and its parents", async () => {
    const root = await realpath(await temp());
    const cfg = join(root, "srv", "graphview-config");
    await mkdir(cfg, { recursive: true });
    vi.stubEnv("GRAPHVIEW_CONFIG_DIR", cfg);
    try {
      expect(resolveCanonicalMounts([m(join(cfg, "credentials.json"))]).ok).toBe(false);
      expect(resolveCanonicalMounts([m(join(root, "srv"))]).ok).toBe(false);
      expect(resolveCanonicalMounts([m(join(root, "other"))]).ok).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("errors on the same canonical path with different modes and dedupes the same mode", async () => {
    const root = await realpath(await temp());
    const target = join(root, "target");
    await mkdir(target);
    const alias = join(root, "alias");
    await symlink(target, alias);
    const conflict = resolveCanonicalMounts([m(alias, "ro"), m(target, "rw")]);
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.error).toMatch(/conflicting mounts.*both "ro" and "rw"/);
    // Lexical aliases of one path conflict too.
    expect(resolveCanonicalMounts([m("/tmp/gv-x", "ro"), m("/tmp/./gv-x", "rw")]).ok).toBe(false);
    const deduped = resolveCanonicalMounts([m(alias, "ro"), m(target, "ro"), m(join(alias, "."), "ro")]);
    expect(deduped.ok).toBe(true);
    if (deduped.ok) expect(deduped.mounts).toEqual([{ path: target, mode: "ro", why: "test mount reason" }]);
  });

  it("startLaneContainer refuses denied mounts before any podman call", async () => {
    const { runner, calls } = fakeRunner([ok("id\n")]);
    const result = await startLaneContainer({
      name: "ctr", image: "img", laneDir: "/lane", workdir: "/lane",
      mounts: [m("//etc")], labels: {}, runner, publishedPorts: [3000],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.recreates).toBe(0);
      expect(result.error).toMatch(/cannot start lane container ctr: refusing mount/);
    }
    expect(calls).toEqual([]);
  });

  it("buildRunArgs hands podman the canonical (symlink-resolved) path", async () => {
    const root = await realpath(await temp());
    const target = join(root, "target");
    await mkdir(target);
    const alias = join(root, "alias");
    await symlink(target, alias);
    const args = buildRunArgs({
      name: "n", image: "i", laneDir: "/lane", workdir: "/lane", labels: {}, publishedPorts: [],
      mounts: [m(join(alias, "sub"))],
    });
    expect(args).toContain("-v");
    expect(args.join(" ")).toContain(`${join(target, "sub")}:${join(target, "sub")}:ro`);
    expect(args.join(" ")).not.toContain(alias);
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
    await readFile(join(data, "images", "podman", first.hash, "built"), "utf8");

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

  it("dockerfileText wins over the host file, is written to the stamp dir, and hashes like the file when equivalent", async () => {
    const root = await temp();
    const project = join(root, "project");
    const data = join(root, "data");
    await mkdir(join(project, ".graph"), { recursive: true });
    await writeFile(join(project, ".graph", "Dockerfile"), "FROM host\n", "utf8");
    const bundled = join(root, "bundled");
    await writeFile(bundled, "FROM bundled\n", "utf8");
    const threaded = "FROM committed\nRUN true\n";
    const { runner, calls } = fakeRunner([fail("no such image"), ok("built\n")]);
    const result = await ensureImage({ projectDir: project, bundledDockerfile: bundled, dataDir: data, runner, dockerfileText: threaded });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.hash).toBe(dockerfileHash(threaded));
    expect(result.tag).toBe(`graphview-${dockerfileHash(threaded)}`);
    expect(result.rebuilt).toBe(true);
    expect(await readFile(join(data, "images", "podman", result.hash, "Dockerfile"), "utf8")).toBe(threaded);
    expect(calls[1]?.[0]).toBe("build");

    await writeFile(join(project, ".graph", "Dockerfile"), threaded, "utf8");
    const fromFile = await ensureImage({ projectDir: project, bundledDockerfile: bundled, dataDir: data, runner: async () => ok("") });
    expect(fromFile).toEqual({ ok: true, tag: result.tag, hash: result.hash, rebuilt: false });
  });

  it("bundled Dockerfile selects the Node tarball by build architecture", async () => {
    const text = await readFile(new URL("../../../docker/Dockerfile", import.meta.url).pathname, "utf8");
    expect(text).toContain("ARG TARGETARCH\n");
    expect(text).toContain("dpkg --print-architecture");
    expect(text).toContain("amd64) node_arch=x64");
    expect(text).toContain("arm64) node_arch=arm64");
    expect(text).toContain("Unsupported architecture");
    expect(text).not.toContain("linux-x64.tar.xz");
  });

  it("bundled Dockerfile pins the base image by digest and verifies the Node tarball before extracting it", async () => {
    const text = await readFile(new URL("../../../docker/Dockerfile", import.meta.url).pathname, "utf8");
    expect(text).toMatch(/^FROM debian:stable-slim@sha256:[0-9a-f]{64}$/m);
    expect(text).not.toMatch(/^FROM debian:stable-slim\s*$/m);
    const download = text.indexOf("node-v${NODE_VERSION}-linux-${node_arch}.tar.xz");
    const sums = text.indexOf("SHASUMS256.txt");
    const verify = text.indexOf("sha256sum -c");
    const extract = text.indexOf("tar -xJf");
    expect(download).toBeGreaterThan(-1);
    expect(sums).toBeGreaterThan(download);
    expect(verify).toBeGreaterThan(sums);
    expect(extract).toBeGreaterThan(verify);
  });

  it("bundled Dockerfile removes Debian's PEP 668 marker so pip can install packages", async () => {
    const text = await readFile(new URL("../../../docker/Dockerfile", import.meta.url).pathname, "utf8");
    expect(text).toContain("python3-pip");
    // Without this, `pip install <pkg>` exits 1 with "externally-managed-environment".
    expect(text).toMatch(/rm -f \/usr\/lib\/python3\*\/EXTERNALLY-MANAGED/);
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

describe("runEphemeralCheck", () => {
  const dir = "/tmp/gv-check-tree";
  /** Runner scripted by podman verb: run/exec/rm, recording every call. */
  const scripted = (exec: CliRunner) => {
    const calls: string[][] = [];
    const runner: CliRunner = async (args, opts) => {
      calls.push(args);
      if (args[0] === "run") return ok("id\n");
      if (args[0] === "exec") return exec(args, opts);
      return ok(""); // rm -f and anything else
    };
    return { runner, calls };
  };

  it("execs the check in a labelled networkless container mounted at the same path, then rms it", async () => {
    const { runner, calls } = scripted(async () => ok("checked\n"));
    const result = await runEphemeralCheck({
      image: "graphview-abc", dir, command: "npm test", timeoutMs: 5_000, runner, name: "gv-check-1",
      labels: { "graphview.graph": "g" },
    });
    expect(result).toEqual({ ok: true, code: 0, out: "checked\n", killed: false });
    const run = calls.find((c) => c[0] === "run")!;
    expect(run).toContain("--network=none");
    expect(run.join(" ")).toContain("graphview.check=1");
    expect(run.join(" ")).toContain("graphview.graph=g");
    expect(run).toContain("-v");
    expect(run[run.indexOf("-v") + 1]).toBe(`${dir}:${dir}:rw`);
    expect(run).not.toContain("-p");
    expect(calls.find((c) => c[0] === "exec")).toEqual(["exec", "-w", dir, "gv-check-1", "bash", "-lc", "npm test"]);
    expect(calls.at(-1)).toEqual(["rm", "-f", "gv-check-1"]);
  });

  it("mounts seeded deps read-only at their host paths so worktree symlinks resolve inside", async () => {
    const { runner, calls } = scripted(async () => ok("checked\n"));
    const result = await runEphemeralCheck({
      image: "graphview-abc", dir, command: "npm test", timeoutMs: 5_000, runner, name: "gv-check-deps",
      mounts: [{ path: "/host/project/node_modules", mode: "ro", why: "milestone check dependencies (read-only)" }],
    });
    expect(result.ok).toBe(true);
    const run = calls.find((c) => c[0] === "run")!;
    expect(run.join(" ")).toContain("-v /host/project/node_modules:/host/project/node_modules:ro");
  });

  it("rms the container after an exec failure, without marking it unavailable", async () => {
    const { runner, calls } = scripted(async () => fail("boom\n", 1));
    const result = await runEphemeralCheck({ image: "i", dir, command: "npm test", timeoutMs: 5_000, runner, name: "gv-check-2" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe(1);
    expect(result.out).toContain("boom");
    expect(result.unavailable).toBeUndefined();
    expect(calls.at(-1)).toEqual(["rm", "-f", "gv-check-2"]);
  });

  it("rms the container on timeout, reporting killed", async () => {
    const { runner, calls } = scripted(async (_args, opts) => await new Promise<CliResult>((resolve) => {
      setTimeout(() => resolve(fail("\npodman command timed out or was aborted", 137)), opts.timeoutMs ?? 5_000);
    }));
    const result = await runEphemeralCheck({ image: "i", dir, command: "sleep 100", timeoutMs: 20, runner, name: "gv-check-3" });
    expect(result).toMatchObject({ ok: false, code: 137, killed: true });
    expect(result.unavailable).toBeUndefined();
    expect(calls.at(-1)).toEqual(["rm", "-f", "gv-check-3"]);
  });

  it("reports unavailable (and never execs) when the container cannot start", async () => {
    const calls: string[][] = [];
    const runner: CliRunner = async (args) => { calls.push(args); return fail("no such image: graphview-x"); };
    const result = await runEphemeralCheck({ image: "graphview-x", dir, command: "npm test", timeoutMs: 5_000, runner, name: "gv-check-4" });
    expect(result.ok).toBe(false);
    expect(result.unavailable).toContain("no such image");
    expect(calls.map((c) => c[0])).toEqual(["run"]);
  });
});

describe("runtimeProfile (Podman vs Docker dialect)", () => {
  it("spells only the divergent verbs per runtime; Podman's argv is unchanged", () => {
    const podman = runtimeProfile("podman");
    expect(podman.detectArgs()).toEqual(["version", "--format", "{{.Client.Version}}"]);
    expect(podman.imageExistsArgs("graphview-abc")).toEqual(["image", "exists", "graphview-abc"]);
    expect(podman.containerExistsArgs("ctr")).toEqual(["container", "exists", "ctr"]);
    expect(podman.topArgs("ctr")).toEqual(["top", "ctr", "-o", "user,pid,ppid,args"]);
    expect(podman.userArgs).toBeUndefined();
    expect(podman.extraEnv).toBeUndefined();

    const docker = runtimeProfile("docker");
    // The Docker client answers with the daemon down, so detection asks the SERVER.
    expect(docker.detectArgs()).toEqual(["version", "--format", "{{.Server.Version}}"]);
    expect(docker.imageExistsArgs("graphview-abc")).toEqual(["image", "inspect", "graphview-abc"]);
    expect(docker.containerExistsArgs("ctr")).toEqual(["container", "inspect", "ctr"]);
    expect(docker.topArgs("ctr")).toEqual(["top", "ctr", "-o", "user,pid,ppid,args"]);
  });

  it("adds --user and a writable HOME only for rootful Docker", () => {
    const rootful = runtimeProfile("docker", { dockerRootless: false });
    const rootless = runtimeProfile("docker", { dockerRootless: true });
    const unknown = runtimeProfile("docker");
    // Docker's --tmpfs is noexec by default; HOME-installed tools need exec, and 1777 stays writable.
    expect(rootful.userArgs).toEqual(["--user", `${process.getuid!()}:${process.getgid!()}`, "--tmpfs", "/tmp/graphview-home:rw,exec,mode=1777", "-e", "HOME=/tmp/graphview-home"]);
    expect(rootless.userArgs).toBeUndefined();
    // Unknown probe result is treated as rootful: --user can only fix ownership.
    expect(unknown.userArgs).toEqual(rootful.userArgs);
    expect(runtimeProfile("podman").userArgs).toBeUndefined();
  });

  it("forwards DOCKER_* only to Docker and only when asked", () => {
    expect(runtimeProfile("docker", { forwardDockerEnv: true }).extraEnv).toEqual(["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"]);
    expect(DOCKER_PROFILE.extraEnv).toEqual(["DOCKER_HOST", "DOCKER_CONFIG", "DOCKER_CONTEXT"]);
    expect(runtimeProfile("docker").extraEnv).toBeUndefined();
    expect(PODMAN_PROFILE.extraEnv).toBeUndefined();
  });

  it("refuses a remote Docker daemon but accepts a local socket or none", () => {
    expect(remoteDockerHost({ HOME: "/nonexistent" })).toBeUndefined();
    expect(remoteDockerHost({ DOCKER_HOST: "unix:///run/user/1000/docker.sock" })).toBeUndefined();
    expect(remoteDockerHost({ DOCKER_HOST: "tcp://10.0.0.2:2375" })).toBe("tcp://10.0.0.2:2375");
    expect(remoteDockerHost({ DOCKER_HOST: "ssh://user@host" })).toBe("ssh://user@host");
    expect(dockerUnavailableReason({ HOME: "/nonexistent" })).toBeUndefined();
    expect(dockerUnavailableReason({ DOCKER_HOST: "tcp://10.0.0.2:2375" })).toMatch(/remote Docker daemon/);
  });

  it("refuses a remote daemon reached through a Docker context", async () => {
    const root = await temp();
    const configDir = join(root, "docker");
    const writeContext = async (name: string, host?: string) => {
      const meta = join(configDir, "contexts", "meta", createHash("sha256").update(name).digest("hex"));
      await mkdir(meta, { recursive: true });
      if (host) await writeFile(join(meta, "meta.json"), JSON.stringify({ Name: name, Endpoints: { docker: { Host: host } } }), "utf8");
    };
    await writeContext("remote", "ssh://user@host");
    await writeContext("local", "unix:///run/user/1000/docker.sock");
    await writeFile(join(configDir, "config.json"), JSON.stringify({ currentContext: "remote" }), "utf8");
    // The active context (from DOCKER_CONFIG/HOME) is enough to reach a remote daemon.
    expect(remoteDockerHost({ DOCKER_CONFIG: configDir })).toBe("ssh://user@host");
    expect(dockerUnavailableReason({ DOCKER_CONFIG: configDir })).toMatch(/remote Docker daemon/);
    // DOCKER_CONTEXT overrides the configured context; a local one is accepted.
    expect(remoteDockerHost({ DOCKER_CONFIG: configDir, DOCKER_CONTEXT: "local" })).toBeUndefined();
    await writeContext("broken");
    expect(remoteDockerHost({ DOCKER_CONFIG: configDir, DOCKER_CONTEXT: "broken" })).toBe("context:broken");
    // HOME selects the config dir when DOCKER_CONFIG is unset.
    expect(remoteDockerHost({ HOME: root })).toBeUndefined();
  });

  it("ignores a non-string currentContext instead of throwing", async () => {
    const configDir = join(await temp(), "docker");
    await mkdir(configDir, { recursive: true });
    for (const currentContext of [42, { name: "remote" }, null, ["remote"], true]) {
      await writeFile(join(configDir, "config.json"), JSON.stringify({ currentContext }), "utf8");
      expect(() => remoteDockerHost({ DOCKER_CONFIG: configDir }), JSON.stringify(currentContext)).not.toThrow();
      expect(remoteDockerHost({ DOCKER_CONFIG: configDir })).toBeUndefined();
    }
  });
});

describe("detectRuntime", () => {
  it("caches per runtime and clears both with resetPodmanCache", async () => {
    const { runner, calls } = fakeRunner([ok("6.2.1\n"), ok("29.10.1\n"), ok('["name=rootless"]\n')]);
    resetPodmanCache();
    expect(await detectRuntime("podman", runner)).toMatchObject({ runtime: "podman", available: true, version: "6.2.1" });
    expect(await detectRuntime("docker", runner)).toMatchObject({ runtime: "docker", available: true, version: "29.10.1", rootless: true });
    // Both cached: no further calls.
    await detectRuntime("podman", runner);
    await detectRuntime("docker", runner);
    expect(calls).toHaveLength(3);
    expect(cachedRuntime("podman")?.version).toBe("6.2.1");
    expect(cachedRuntime("docker")?.rootless).toBe(true);
    resetPodmanCache();
    expect(cachedPodman()).toBeUndefined();
    expect(cachedRuntime("docker")).toBeUndefined();
  });

  it("classifies Docker's two-step probe: daemon unreachable vs socket permission denied", async () => {
    resetPodmanCache();
    const down = fakeRunner([fail("failed to connect to the docker API at unix:///nonexistent.sock: no such file or directory", 1)]);
    expect(await detectRuntime("docker", down.runner, true)).toMatchObject({ available: false, daemonDown: true });
    expect(await detectRuntime("docker", down.runner, true)).not.toMatchObject({ permissionDenied: true });
    const denied = fakeRunner([fail("permission denied while trying to connect to the docker API at unix:///docker.sock", 1)]);
    // A permission failure is its own class, not also "daemon down".
    expect(await detectRuntime("docker", denied.runner, true)).toMatchObject({ available: false, permissionDenied: true });
    expect((await detectRuntime("docker", denied.runner, true)).daemonDown).toBeUndefined();
    // A missing binary is neither: it is an install problem.
    const missing = fakeRunner([fail("docker: command not found", 127)]);
    expect(await detectRuntime("docker", missing.runner, true)).toMatchObject({ available: false });
    expect((await detectRuntime("docker", missing.runner, true)).daemonDown).toBeUndefined();
    // Docker's detection asks the server version, never the client one.
    expect(down.calls[0]).toEqual(["version", "--format", "{{.Server.Version}}"]);
  });

  it("reports Docker's setup, including the root-equivalence warning", () => {
    expect(DOCKER_SETUP.commands.arch).toContain("pacman -S docker");
    expect(DOCKER_SETUP.commands.debian).toContain("apt install docker.io");
    expect(DOCKER_SETUP.commands.fedora).toContain("dnf install docker");
    expect(DOCKER_SETUP.commands.macos).toContain("brew install --cask docker");
    expect(DOCKER_SETUP.daemonHint).toMatch(/daemon/i);
    expect(DOCKER_SETUP.securityHint).toMatch(/root-equivalent/);
  });
});

describe("resolveRuntime", () => {
  it("auto prefers Podman, and falls back to Docker when Podman is missing", async () => {
    resetPodmanCache();
    // Both available: Podman wins.
    const both = fakePodman();
    const pref = await resolveRuntime("auto", { runner: both.runner, env: {} });
    expect(pref.ok && pref.runtime).toBe("podman");
    resetPodmanCache();
    // Podman missing, Docker present: auto falls through to Docker.
    const dockerOnly = fakePodman({ runtime: "docker" });
    const fallbackRunner: CliRunner = async (args, opts) =>
      args[0] === "version" && args[2] === "{{.Client.Version}}" ? { ok: false, code: 127, stdout: "", stderr: "podman: command not found" } : dockerOnly.runner(args, opts);
    const fell = await resolveRuntime("auto", { runner: fallbackRunner, env: {} });
    expect(fell.ok && fell.runtime).toBe("docker");
  });

  it("an explicit runtime never silently falls back", async () => {
    resetPodmanCache();
    const docker = fakePodman({ runtime: "docker" });
    const dockerMissing: CliRunner = async (args, opts) =>
      args[0] === "version" && args[2] === "{{.Server.Version}}" ? { ok: false, code: 1, stdout: "", stderr: "Cannot connect to the Docker daemon" } : docker.runner(args, opts);
    const explicit = await resolveRuntime("docker", { runner: dockerMissing, env: {} });
    expect(explicit.ok).toBe(false);
    if (!explicit.ok) expect(explicit.error).toMatch(/^docker is not available/);
    resetPodmanCache();
    // Neither runtime: auto reports both, and a remote Docker daemon is refused before any call.
    const neither: CliRunner = async () => ({ ok: false, code: 127, stdout: "", stderr: "command not found" });
    const none = await resolveRuntime("auto", { runner: neither, env: {} });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toMatch(/neither Podman nor Docker is available: Podman: .*; Docker: /);
    resetPodmanCache();
    const remote = await resolveRuntime("docker", { runner: docker.runner, env: { DOCKER_HOST: "ssh://user@host" } });
    expect(remote.ok).toBe(false);
    if (!remote.ok) expect(remote.error).toMatch(/remote Docker daemon/);
  });
});

describe("fakePodman runtime dialects", () => {
  it("answers Docker's version, image inspect and container inspect; defaults stay Podman", async () => {
    const docker = fakePodman({ runtime: "docker" });
    expect(await docker.runner(["version", "--format", "{{.Server.Version}}"], {})).toMatchObject({ ok: true, stdout: "29.10.1\n" });
    expect(await docker.runner(["image", "inspect", "x"], {})).toMatchObject({ ok: true });
    expect(await docker.runner(["container", "inspect", "x"], {})).toMatchObject({ ok: false, code: 1 });
    const podman = fakePodman();
    expect(await podman.runner(["version", "--format", "{{.Client.Version}}"], {})).toMatchObject({ ok: true, stdout: "6.2.1\n" });
    expect(await podman.runner(["container", "exists", "x"], {})).toMatchObject({ ok: false, code: 125 });
  });
});

describe("Docker user mapping in run args", () => {
  const base = { name: "n", image: "i", laneDir: "/l", workdir: "/l", mounts: [], labels: {}, publishedPorts: [] };

  it("Podman emits nothing new; rootful Docker adds --user and HOME", () => {
    const podman = buildRunArgs({ ...base, profile: runtimeProfile("podman") });
    expect(podman).toEqual(buildRunArgs(base));
    const rootful = buildRunArgs({ ...base, profile: runtimeProfile("docker", { dockerRootless: false }) });
    const uid = process.getuid!();
    expect(rootful.slice(0, 9)).toEqual(["run", "-d", "--name", "n", "--user", `${uid}:${process.getgid!()}`, "--tmpfs", "/tmp/graphview-home:rw,exec,mode=1777", "-e"]);
    expect(rootful).toContain("HOME=/tmp/graphview-home");
    // Rootless Docker: the namespace already maps the host user.
    expect(buildRunArgs({ ...base, profile: runtimeProfile("docker", { dockerRootless: true }) })).not.toContain("--user");
  });

  it("the fingerprint differs across runtimes and with the user mapping", () => {
    // The runtime label is stamped by buildRunArgs, so even a rootless Docker lane (no --user)
    // mismatches Podman without the caller labelling anything.
    const podman = containerFingerprint({ ...base, profile: runtimeProfile("podman") });
    const dockerRootful = containerFingerprint({ ...base, profile: runtimeProfile("docker", { dockerRootless: false }) });
    const dockerRootless = containerFingerprint({ ...base, profile: runtimeProfile("docker", { dockerRootless: true }) });
    expect(new Set([podman, dockerRootful, dockerRootless]).size).toBe(3);
  });

  it("stamps graphview.runtime on the container at start, visible to inspection", async () => {
    const fake = fakePodman({ runtime: "docker" });
    const profile = runtimeProfile("docker", { dockerRootless: false });
    const started = await startLaneContainer({
      name: "ctr", image: "img", laneDir: "/lane", workdir: "/lane", mounts: [], labels: {},
      runner: fake.runner, publishedPorts: [], profile,
    });
    expect(started.ok).toBe(true);
    expect((await inspectLane("ctr", fake.runner, profile)).labels["graphview.runtime"]).toBe("docker");
  });
});

describe("ensureImage per runtime", () => {
  it("namespaces the stamp and lock per runtime and uses each runtime's exists verb", async () => {
    const root = await temp();
    const bundled = join(root, "Dockerfile");
    await writeFile(bundled, "FROM debian:stable-slim\n", "utf8");
    const data = join(root, "data");
    const podman = fakeRunner([fail("no such image"), ok("built\n")]);
    const p = await ensureImage({ projectDir: root, bundledDockerfile: bundled, dataDir: data, runner: podman.runner });
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(podman.calls[0]).toEqual(["image", "exists", p.tag]);
    await readFile(join(data, "images", "podman", p.hash, "built"), "utf8");
    const docker = fakeRunner([
      fail("Error response from daemon: No such image", 1), ok("built\n"),
    ]);
    const d = await ensureImage({ projectDir: root, bundledDockerfile: bundled, dataDir: data, runner: docker.runner, profile: runtimeProfile("docker", { dockerRootless: true }) });
    expect(d.ok).toBe(true);
    if (!d.ok) return;
    // Same Dockerfile content, its own stamp: the Podman hint never feeds the Docker check.
    expect(d.hash).toBe(p.hash);
    expect(docker.calls[0]).toEqual(["image", "inspect", d.tag]);
    await readFile(join(data, "images", "docker", d.hash, "built"), "utf8");
    expect(docker.calls.some((c) => c[0] === "build")).toBe(true);
    // Once Docker's image exists, its own stamp is reused (the per-runtime check is authoritative).
    const cached = await ensureImage({ projectDir: root, bundledDockerfile: bundled, dataDir: data, runner: async () => ok("[]\n"), profile: runtimeProfile("docker", { dockerRootless: true }) });
    expect(cached).toEqual({ ok: true, tag: d.tag, hash: d.hash, rebuilt: false });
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

  it("reads a Docker lane through the same parser (spike fixture shape)", async () => {
    const fake = fakePodman({ runtime: "docker" });
    await fake.runner(["run", "-d", "--name", "ctr", "--label", "graphview.lane=l", "img", "sleep", "infinity"], {});
    const result = await inspectLane("ctr", fake.runner, runtimeProfile("docker"));
    expect(result.status).toBe("running");
    expect(result.labels).toEqual({ "graphview.lane": "l" });
    // Docker prints USER PID PPID COMMAND; the header-agnostic parser still maps it.
    expect(result.processes[0]).toMatchObject({ PID: "1", COMMAND: "sleep" });
    expect(result.published).toEqual([{ containerPort: 3000, hostPort: 49153, hostIp: "127.0.0.1" }]);
    expect(fake.calls.find((c) => c[0] === "top")).toEqual(["top", "ctr", "-o", "user,pid,ppid,args"]);
  });

  it("parses a null label map (Podman's no-label inspect output) as {}", async () => {
    const { runner } = fakeRunner([ok('"running"\n"img"\nnull\n')]);
    expect((await inspectLane("ctr", runner)).labels).toEqual({});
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

  it("forwards both channels tagged by stream and keeps stderr out of the stdout fallback", async () => {
    const events: Array<[string, string | undefined]> = [];
    const runner: CliRunner = async (args, opts) => {
      if (args[0] === "container") return ok("");
      opts.onOutput?.("out-1\n", "stdout");
      opts.onOutput?.("err-1\n", "stderr");
      return { ok: true, code: 0, stdout: "", stderr: "err-1\n" };
    };
    const handle = await attachLaneContainer("ctr", runner);
    const result = await handle!.exec(["bash", "-lc", "test"], {
      cmd: ["bash", "-lc", "test"], timeoutMs: 5_000, onOutput: (chunk, stream) => events.push([chunk, stream]),
    });
    expect(events).toEqual([["out-1\n", "stdout"], ["err-1\n", "stderr"]]);
    expect(result.out).toBe("out-1\nerr-1\n");
  });

  it("streams stdout and stderr from the production runner with their stream tag", async () => {
    const bin = await temp();
    const fake = join(bin, "podman");
    await writeFile(fake, "#!/bin/sh\nprintf 'out-line\\n'\nprintf 'err-line\\n' >&2\n", "utf8");
    await chmod(fake, 0o755);
    const seen: Array<[string, string | undefined]> = [];
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    try {
      const result = await systemPodmanRunner(["version"], {
        timeoutMs: 10_000, onOutput: (chunk, stream) => seen.push([chunk, stream]),
      });
      expect(result.ok).toBe(true);
      const byStream = (s: string) => seen.filter(([, stream]) => stream === s).map(([chunk]) => chunk).join("");
      expect(byStream("stdout")).toBe("out-line\n");
      expect(byStream("stderr")).toBe("err-line\n");
    } finally {
      vi.unstubAllEnvs();
    }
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

  // The runner may take its full timeoutMs plus its SIGTERM/SIGKILL grace (podman.ts) before
  // settling; Vitest's 5s default would kill this test first under CI load (Q-173). Derive both
  // bounds from timeoutMs so they cannot drift below it again.
  const spawnProbeTimeoutMs = 10_000;
  it("uses the production runner's execFile/spawn path with a killable timeout and 64 KB tail", async () => {
    // systemPodmanRunner is a spawn-based runner: verify it stays killable and bounded.
    const controller = new AbortController();
    const chunks: string[] = [];
    const started = Date.now();
    const result = await systemPodmanRunner(["version", "--format", "{{.Client.Version}}"], {
      signal: controller.signal, timeoutMs: spawnProbeTimeoutMs, onOutput: (c) => chunks.push(c),
    });
    expect(typeof result.ok).toBe("boolean");
    expect(typeof result.code).toBe("number");
    expect(Date.now() - started).toBeLessThan(spawnProbeTimeoutMs + 5_000);
    expect(chunks.join("").length).toBeLessThanOrEqual(64 * 1024);
    // Missing podman is fine in unit tests; detection reports setup instructions instead.
  }, spawnProbeTimeoutMs + 10_000);
});

// Real Podman integration: explicitly gated, never required by the default unit suite.
const podmanAvailable = async (): Promise<boolean> => {
  try {
    const r = await run("podman", ["version"], { timeout: 10_000 });
    return r.stdout.includes("Version");
  } catch { return false; }
};
const integration = process.env.GV_PODMAN_TESTS === "1" ? describe : describe.skip;

integration("podman integration (GV_PODMAN_TESTS=1)", () => {
  beforeAll(async () => {
    if (!await podmanAvailable()) throw new Error("GV_PODMAN_TESTS=1 but Podman is not available (podman version failed); install Podman or unset GV_PODMAN_TESTS");
  });
  // Real containers: use this host's actual cgroup delegation, not the unit suite's pin.
  beforeEach(() => setDelegatedCgroupControllers(null));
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
