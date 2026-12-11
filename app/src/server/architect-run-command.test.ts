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
import { resetTestFakePodman, testFakePodman } from "./engine/run.ts";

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
    vi.unstubAllEnvs();
    resetTestFakePodman();
    if (dir) rmSync(dir, { recursive: true, force: true });
    engine = undefined;
    dir = undefined;
  }
});

async function setup(mode: "host" | "container" = "host") {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "graphview-run-command-")));
  const projectDir = dir;
  mkdirSync(join(dir, "data"), { recursive: true });
  writeFileSync(join(dir, "data", "architect-shell.json"), JSON.stringify({ version: 1, mode, updatedAt: new Date().toISOString() }));
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const m = faux.getModel();
  const model = { provider: m.provider, modelId: m.id };
  engine = await createEngine({ projectDir, dataDir: join(dir, "data"), models, onPropose: async () => ({ ok: true, text: "stub" }) });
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

async function waitForTools(engine: Engine, id: number, name: string, count: number) {
  return vi.waitFor(async () => {
    const items = (await engine.items(id)).items.filter((it) => it.kind === "tool" && it.name === name);
    if (items.length < count || items.some((it) => it.kind === "tool" && it.status === "running")) throw new Error(`Waiting for ${count} ${name} tools`);
    return items;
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
  expect(item.output).toContain("[graphview:architect-shell] HOST (full access)");
  for (const value of [projectDir, "inherited", "stderr marker"]) expect(item.output).toContain(value);
  expect(item.output).not.toContain("output-head");
  expect(item.output).toMatch(/Command exited with code 7$/);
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

it("runs the default container shell with both streams and no host exec", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  vi.stubEnv("GV_TEST_ARCH_COMMAND", "host-secret-value");
  const { engine, faux, id } = await setup("container");
  const fake = testFakePodman();
  fake.execOutput = () => ({ stdout: "container stdout\n", stderr: "container stderr\n" });
  const hostExec = vi.spyOn(NodeExecutionEnv.prototype, "exec");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo $GV_TEST_ARCH_COMMAND" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run in the sandbox");
  const item = await waitForTool(engine, id, "run_command", "done");
  expect(hostExec).not.toHaveBeenCalled();
  expect(fake.execs[0]?.[0]).toMatch(/^gv-[a-f0-9]{8}-architect$/);
  const create = fake.calls.find((call) => call[0] === "run")!;
  expect(create).toContain(`-v`);
  expect(create).toContain(`${realpathSync(dir!)}:${realpathSync(dir!)}:rw`);
  expect(create).toContain("graphview.purpose=architect-shell");
  expect(create).not.toContain("-p");
  expect(create).not.toContain("--env-file");
  expect(item.output).toContain("[graphview:architect-shell] container");
  expect(item.output).toContain("container stdout");
  expect(item.output).toContain("container stderr");
  expect(item.output).not.toContain("host-secret-value");
});

it("puts exec -w before the Architect container name", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id, projectDir } = await setup("container");
  const fake = testFakePodman();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo order" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Check argv order");
  await waitForTool(engine, id, "run_command", "done");
  const exec = fake.calls.find((call) => call[0] === "exec")!;
  const name = exec[3]!;
  expect(name).toMatch(/^gv-[a-f0-9]{8}-architect$/);
  expect(exec.slice(0, 4)).toEqual(["exec", "-w", realpathSync(projectDir), name]);
  expect(exec.indexOf("-w")).toBeLessThan(exec.indexOf(name));
});

it("reuses the Architect container across commands", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id } = await setup("container");
  const fake = testFakePodman();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo one" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo two" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run twice");
  await waitForTools(engine, id, "run_command", 2);
  expect(fake.calls.filter((call) => call[0] === "run")).toHaveLength(1);
  expect(fake.calls.filter((call) => call[0] === "exec")).toHaveLength(2);
});

it("switches between host and container when the mode changes", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id } = await setup("host");
  const fake = testFakePodman();
  const hostExec = vi.spyOn(NodeExecutionEnv.prototype, "exec");
  const hostCommands = () => hostExec.mock.calls.map(([cmd]) => JSON.stringify(cmd));
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo host" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "First on host");
  await waitForTools(engine, id, "run_command", 1);
  expect(hostCommands().filter((cmd) => cmd.includes("echo host"))).toHaveLength(1);
  writeFileSync(join(dir!, "data", "architect-shell.json"), JSON.stringify({ version: 1, mode: "container", updatedAt: new Date().toISOString() }));
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo container" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Then in the container");
  await waitForTools(engine, id, "run_command", 2);
  expect(hostCommands().filter((cmd) => cmd.includes("echo container"))).toHaveLength(0);
  expect(fake.calls.filter((call) => call[0] === "exec")).toHaveLength(1);
});

it("kills the timed-out command's process group inside the container", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id } = await setup("container");
  const fake = testFakePodman();
  fake.execTimeout = (cmd) => cmd.includes("sleep 100");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "sleep 100", timeout: 1 }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Run a slow command");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(item.output).toMatch(/timed out after 1 seconds/);
  const execs = fake.calls.filter((call) => call[0] === "exec");
  expect(execs).toHaveLength(2);
  const cleanup = execs[1]!.join(" ");
  expect(cleanup).toContain("kill -TERM -- -");
  expect(cleanup).toContain("kill -KILL -- -");
  expect(cleanup).toMatch(/\/tmp\/gv-architect-[0-9a-f-]+\.pid/);
});

it("blocks git history changes in container mode", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "1");
  const { engine, faux, id } = await setup("container");
  const fake = testFakePodman();
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "git commit -am unsafe" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Try git");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(item.output).toContain("the user owns git history");
  expect(item.output).toContain("[graphview:architect-shell] container gv-");
  expect(fake.execs).toEqual([]);
});

it("fails closed when Podman is unavailable", async () => {
  vi.stubEnv("GV_TEST_FAKE_PODMAN", "missing");
  const { engine, faux, id } = await setup("container");
  const hostExec = vi.spyOn(NodeExecutionEnv.prototype, "exec");
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("run_command", { command: "echo must-not-run-on-host" }), { stopReason: "toolUse" }),
    fauxAssistantMessage("done"),
  ]);
  await engine.sendMessage(id, "Try the shell");
  const item = await waitForTool(engine, id, "run_command", "error");
  expect(item.output).toContain("Podman is required");
  expect(item.output).toContain("Install and configure Podman");
  expect(hostExec).not.toHaveBeenCalled();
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
