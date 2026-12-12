import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { projectId } from "./paths.ts";
import { laneDir, removeGraphLanes, runtimeSetupInstructions, setupGraph } from "./workspaces.ts";
import { DOCKER_SETUP, resetPodmanCache, type CliRunner } from "./podman.ts";
import type { Graph } from "../../shared/types.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../../..");
const EXPANDED = "~/.local/share/graphview/<project id>/lanes/<project id>/<graph>/<lane>";

describe("lane clone path (Q-13)", () => {
  it("laneDir joins dataDir (per-project dir), lanes, project id, graph, lane", () => {
    const projectDir = mkdtempSync(join(tmpdir(), "graphview-q13-"));
    const id = projectId(projectDir);
    // Production dataDir is projectDataDir(projectDir) = <dataRoot>/<id>.
    const dataDir = join("/home/user/.local/share/graphview", id);
    expect(laneDir(dataDir, projectDir, "my-graph", "lane-1")).toBe(
      join(dataDir, "lanes", id, "my-graph", "lane-1"),
    );
  });

  it("README and LaneInfo comment spell out both project-id segments", () => {
    const readme = readFileSync(join(repoRoot, "README.md"), "utf8");
    expect(readme).toContain(EXPANDED);
    expect(readme).not.toContain("~/.local/share/graphview/<project hash>/lanes/<graph>/<lane>");

    const runstate = readFileSync(join(repoRoot, "app/src/shared/runstate.ts"), "utf8");
    expect(runstate).toContain(EXPANDED);
  });
});

describe("graph cleanup path (Q-192)", () => {
  it("removeGraphLanes deletes the real lane root and no exported helper targets <worktrees>/lanes/<graph>", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "graphview-q192-"));
    const projectDir = mkdtempSync(join(tmpdir(), "graphview-q192-project-"));
    const realLane = laneDir(dataDir, projectDir, "my-graph", "lane-1");
    const decoy = join(dataDir, "worktrees", "lanes", "my-graph", "keep.txt");
    mkdirSync(realLane, { recursive: true });
    mkdirSync(dirname(decoy), { recursive: true });
    writeFileSync(decoy, "keep");

    await removeGraphLanes(dataDir, projectDir, "my-graph");

    expect(existsSync(realLane)).toBe(false);
    expect(existsSync(decoy)).toBe(true);
    // The old removeGraphWorktrees deleted that decoy path and never the real lanes.
    const ws = await import("./workspaces.ts");
    expect("removeGraphWorktrees" in ws).toBe(false);
  });
});

describe("run gate runtime instructions", () => {
  const none = {
    ok: false as const, error: "neither is available",
    podman: { runtime: "podman" as const, available: false, error: "podman: command not found" },
    docker: { runtime: "docker" as const, available: false, error: "Cannot connect to the Docker daemon", daemonDown: true },
  };
  it("auto with neither shows both install blocks", () => {
    const text = runtimeSetupInstructions("auto", none);
    expect(text).toContain("Podman is not installed");
    expect(text).toContain("sudo apt install podman");
    expect(text).toContain("Docker is not available");
    expect(text).toContain("sudo apt install docker.io");
    expect(text).toContain(DOCKER_SETUP.daemonHint);
  });
  it("an explicit runtime shows only its own block and never silently falls back", () => {
    expect(runtimeSetupInstructions("docker", none)).not.toContain("Podman is not installed");
    expect(runtimeSetupInstructions("docker", none)).toContain("Docker is not available");
    expect(runtimeSetupInstructions("podman", none)).toContain("Podman is not installed");
    expect(runtimeSetupInstructions("podman", none)).not.toContain("Docker is not available");
  });
});

describe("run gate honours the selected container runtime", () => {
  const graph: Graph = {
    name: "g", goal: "gate", version: 1, edges: [],
    nodes: [{ id: "a", title: "a", prompt: "do", input: { files: [] }, output: { files: [], summary: true } }],
  };
  const gitRepo = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "graphview-gate-"));
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Graphview Test");
    git("config", "user.email", "test@example.com");
    writeFileSync(join(dir, "README.md"), "initial\n");
    git("add", "-A");
    git("commit", "-qm", "initial");
    return dir;
  };
  // One fake CLI for both probes: it identifies the runtime from the detect args and reports it missing.
  const probeRunner = (available: { podman: boolean; docker: boolean }): CliRunner => async (args) => {
    const runtime = args.includes("{{.Server.Version}}") ? "docker" : "podman";
    if (!available[runtime]) return { ok: false, code: 127, stdout: "", stderr: `${runtime}: command not found` };
    const stdout = args[0] === "version" ? (runtime === "docker" ? "29.0.0" : "6.2.1")
      : args[0] === "info" ? '["name=seccomp,profile=builtin"]' : "";
    return { ok: true, code: 0, stdout, stderr: "" };
  };
  const gate = async (containerRuntime: "podman" | "docker", available: { podman: boolean; docker: boolean }) => {
    resetPodmanCache();
    return setupGraph({ graph, projectDir: gitRepo(), dataDir: mkdtempSync(join(tmpdir(), "graphview-gate-data-")), containerRuntime, podmanRunner: probeRunner(available) });
  };

  it("explicit docker never falls back to an available Podman", async () => {
    const result = await gate("docker", { podman: true, docker: false });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("Docker is not available");
    expect(result.error).not.toContain("Podman is not installed");
  });

  it("explicit podman never falls back to an available Docker", async () => {
    const result = await gate("podman", { podman: false, docker: true });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("Podman is not installed");
    expect(result.error).not.toContain("Docker is not available");
  });
});
