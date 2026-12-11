import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ExecutionError, err } from "@earendil-works/pi-durable/env";
import { Harness } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { createEngine, type Engine } from "./engine/engine.ts";
import { runSettings } from "./engine/settings.ts";
import { testFakePodman, resetTestFakePodman } from "./engine/run.ts";
import { resetPodmanCache } from "./engine/podman.ts";
import { projectId } from "./engine/paths.ts";

const MAX_OUTPUT_CHARS = runSettings().toolOutputChars;
import type { Graph } from "../shared/types.ts";

let engine: Engine | undefined;
let dir: string | undefined;
const longOutput = `output-head${"x".repeat(MAX_OUTPUT_CHARS + 100)}\n`;
const printLongOutput = `printf 'output-head%0*d\\n' ${MAX_OUTPUT_CHARS + 100} 0`;

afterEach(async () => {
  try { await engine?.close(); }
  finally {
    vi.restoreAllMocks();
    resetTestFakePodman();
    resetPodmanCache();
    vi.unstubAllEnvs();
    if (dir) rmSync(dir, { recursive: true, force: true });
    engine = undefined;
    dir = undefined;
  }
});

async function setup(mode: "host" | null = "host") {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-run-command-")));
  const projectDir = dir;
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const model = { provider: m.provider, modelId: m.id };
  engine = await createEngine({ projectDir, dataDir: join(dir, "data"), models, onPropose: async () => ({ ok: true, text: "stub" }) });
  if (mode) await engine.run.setArchitectShell(mode);
  const id = await engine.createArchitect({ graphName: "g", model });
  return { projectDir, engine, faux, model, id };
}

async function waitForTool(engine: Engine, id: number, name: string, status: "running" | "done" | "error") {
  return vi.waitFor(async () => {
    const item = (await engine.items(id)).items.find((it) => it.kind === "tool" && it.name === name);
    if (item?.kind !== "tool" || item.status !== status) throw new Error(`Waiting for ${name} (${status})`);
    return item;
  }, { timeout: 5000, interval: 25 });
}

function useSpawnFallback() {
  const open = Harness.open.bind(Harness);
  vi.spyOn(Harness, "open").mockImplementation((storage, opts, context) => open(storage, { ...opts, env: undefined }, context));
}

it("offers run_command to the Architect and runs bash in the project with inherited env", async () => {
  const { engine, faux, id, projectDir } = await setup();
  vi.stubEnv("GV_TEST_ARCH_COMMAND", "inherited");
  const exec = vi.spyOn(NodeExecutionEnv.prototype, "exec");
  const command = `${printLongOutput}; printf '%s\\n' "$PWD" "$GV_TEST_ARCH_COMMAND"; printf 'stderr marker\\n' >&2; exit 7`;
  let offered: string[] = [];
  faux.setResponses([
    (context) => {
      offered = context.messages.flatMap((m) => m.role === "system" ? m.toolsAdded?.map((t) => t.name) ?? [] : []);
      return fauxAssistantMessage(fauxToolCall("run_command", { command }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run my command");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(offered).toContain("run_command");
  expect(offered).not.toContain("bash");
  expect(exec).toHaveBeenCalledWith(["bash", "-lc", command], expect.objectContaining({ cwd: projectDir, timeout: 600, inheritEnv: true }), expect.anything());
  expect(item).toMatchObject({ tool: "shell", exitCode: 7 });
  for (const value of [projectDir, "inherited", "stderr marker"]) expect(item.output).toContain(value);
  expect(item.output).not.toContain("output-head");
  expect(item.output).toContain("[graphviz:architect-shell] HOST (full access)");
  expect(item.output).toMatch(/Command exited with code 7$/);
});

it("runs in the default container without calling the host execution environment", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id, projectDir } = await setup(null);
  const exec = vi.spyOn(NodeExecutionEnv.prototype, "exec");
  testFakePodman().execOutput = () => ({ stdout: "container output\n", stderr: "container stderr\n", code: 7 });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo test" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run a command");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(exec).not.toHaveBeenCalled();
  expect(item.output).toContain(`[graphviz:architect-shell] container gv-${projectId(projectDir).slice(0, 8)}-architect`);
  expect(item.output).toContain("container output");
  expect(item.output).toContain("container stderr");
  expect(item.output).toContain("Command exited with code 7");
  const execCall = testFakePodman().calls.find((args) => args[0] === "exec")!;
  expect(execCall).toContain("-w");
  expect(execCall).toContain(projectDir);
});

it("fails closed when Podman is unavailable and blocks git history commands in container mode", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  const { engine, faux, id } = await setup(null);
  const exec = vi.spyOn(NodeExecutionEnv.prototype, "exec");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo must-not-run" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run without Podman");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(exec).not.toHaveBeenCalled();
  expect(item.output).toContain("sudo pacman -S podman");
  expect(item.output).toContain("Set this project's Architect shell to Host in Settings");
});

it("blocks git history commands in container mode before contacting Podman", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id } = await setup(null);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "git commit -m test" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Try a blocked command");
  const blocked = await waitForTool(engine, id, "run_command", "error");
  expect(blocked.output).toContain("user owns git history");
  expect(testFakePodman().calls).toEqual([]);
});

it.each([false, true])("streams both channels before killing a timed-out command (spawn fallback: %s)", async (fallback) => {
  if (fallback) useSpawnFallback();
  const { engine, faux, id } = await setup();
  const command = `${printLongOutput}; echo stdout-marker; echo stderr-marker >&2; exec sleep 20`;
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command, timeout: 2 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run a slow command");
  await vi.waitFor(async () => {
    const live = (await engine.items(id)).items.find((it) => it.kind === "tool" && it.name === "run_command");
    expect(live).toMatchObject({ status: "running", output: expect.stringContaining("stdout-marker") });
    expect(live).toHaveProperty("output", expect.stringContaining("stderr-marker"));
  }, { timeout: 5000, interval: 25 });
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(item.output).not.toContain("output-head");
  expect(item.output).toMatch(/timed out after 2 seconds$/);
  expect(item.output).toContain("stderr-marker");
}, 10_000);

it("settles the spawn fallback after bash exits even if a detached descendant holds stdout open", async () => {
  useSpawnFallback();
  const { projectDir, engine, faux, id } = await setup();
  const pidFile = join(projectDir, "detached.pid");
  writeFileSync(join(projectDir, "detach.cjs"), `
    const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
      detached: true, stdio: ["ignore", 1, 2],
    });
    require("node:fs").writeFileSync("detached.pid", String(child.pid));
    child.unref();
  `);
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "node detach.cjs && echo launcher-exited; exit", timeout: 2 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  try {
    await engine.sendMessage(id, "Run the launcher");
    const item = await waitForTool(engine, id, "run_command", "error");
    expect(item.output).toContain("launcher-exited");
    expect(item.output).toMatch(/timed out after 2 seconds$/);
    expect(() => process.kill(Number(readFileSync(pidFile, "utf8")), 0)).not.toThrow();
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, "utf8"));
      if (pid > 0) {
        try { process.kill(pid, "SIGKILL"); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
      }
    }
  }
}, 10_000);

it("keeps the Architect spawn error visible after a long retained output", async () => {
  const { engine, faux, id } = await setup();
  vi.spyOn(NodeExecutionEnv.prototype, "exec").mockImplementation(async (_command, opts, context) => {
    opts?.onOutput?.(longOutput, context, { stream: "stdout" });
    opts?.onOutput?.("stderr marker\n", context, { stream: "stderr" });
    return err(new ExecutionError("spawn_error", "spawn bash failed"));
  });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo test" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run my command");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(item.output).not.toContain("output-head");
  expect(item.output).toMatch(/stderr marker\s+command failed to run: spawn bash failed$/);
});

it("keeps run_command off nodes and passes the node bash timeout in seconds, retaining spawn failure output", async () => {
  const { engine, faux, model, projectDir } = await setup();
  const graph: Graph = {
    name: "g", version: 1, goal: "test",  defaultModel: `${model.provider}/${model.modelId}`,
    nodes: [{ id: "a", title: "A", prompt: "Try a shell command", isolation: "host", input: { files: [] }, output: { files: ["out.txt"], summary: true } }],
    edges: [],
  };
  mkdirSync(join(projectDir, ".graph/g"), { recursive: true });
  writeFileSync(join(projectDir, ".graph/g/graph.json"), JSON.stringify(graph));
  writeFileSync(join(projectDir, "out.txt"), "already present");
  const exec = vi.spyOn(NodeExecutionEnv.prototype, "exec").mockImplementation(async (_command, opts, context) => {
    opts?.onOutput?.(longOutput, context, { stream: "stdout" });
    opts?.onOutput?.("partial output\n", context, { stream: "stdout" });
    opts?.onOutput?.("stderr marker\n", context, { stream: "stderr" });
    return err(new ExecutionError("spawn_error", "spawn failure marker"));
  });
  let offered: string[] = [];
  faux.setResponses([
    (context) => {
      offered = context.messages.flatMap((m) => m.role === "system" ? m.toolsAdded?.map((t) => t.name) ?? [] : []);
      return fauxAssistantMessage(fauxToolCall("bash", { command: "echo test", timeout: 15 }), { stopReason: "toolUse" });
    },
    fauxAssistantMessage(fauxToolCall("submit_output", { files: ["out.txt"], summary: "done" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  expect(await engine.run.startRun("g")).toEqual({ ok: true });
  const nodeId = await vi.waitFor(async () => {
    const id = await engine.run.nodeConversation("g", "a");
    if (id === null) throw new Error("Waiting for the node conversation");
    return id;
  }, { timeout: 5000, interval: 25 });
  const item = await waitForTool(engine, nodeId, "bash", "error");
  expect(offered).toContain("bash");
  expect(offered).not.toContain("run_command");
  expect(exec).toHaveBeenCalledWith("echo test", expect.objectContaining({ timeout: 15 }), expect.anything());
  expect(item.output).not.toContain("output-head");
  expect(item.output).toMatch(/partial output\nstderr marker\s+command failed to run: spawn failure marker$/);
}, 15_000);
