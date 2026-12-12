import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs, parseDuration, parseGoal } from "./args.ts";
import {
  ApiClient, buildEnvelope, CliError, EXIT, exitCodeFor, exitReasonFor, loadConfig, resolveProjectId, settled, waitForProposal, waitForRun,
  type GraphResponse,
} from "./client.ts";
import { execFileSync } from "node:child_process";
import { createDemoEnvironment, initializeDemoRepo, main, parseTaskId, waitForDemoChild, withDemoTempDir } from "./main.ts";
import { projectId } from "../server/engine/paths.ts";
import { registerDirectiveModels } from "../server/engine/directive-model.ts";
import type { LiveRunState } from "../shared/runstate.ts";

const live = (over: Partial<LiveRunState> = {}): LiveRunState => ({ status: "running", nodes: {}, inbox: [], ...over });

describe("args", () => {
  it("parses commands, positionals and flags", () => {
    const args = parseCliArgs(["run", "goal.md", "--name", "ci", "--wait"]);
    expect(args.command).toBe("run");
    expect(args.positionals).toEqual(["goal.md"]);
    expect(args.values.name).toBe("ci");
    expect(args.values.wait).toBe(true);
  });

  it("recognizes the no-key demo entry point", () => {
    const args = parseCliArgs(["--demo"]);
    expect(args.values.demo).toBe(true);
  });

  it("treats the first positional after token as the subcommand", () => {
    const args = parseCliArgs(["token", "create", "--scope", "read", "--scope", "run"]);
    expect(args.subcommand).toBe("create");
    expect(args.positionals).toEqual([]);
    expect(args.values.scope).toEqual(["read", "run"]);
  });

  it("rejects unknown flags", () => {
    expect(() => parseCliArgs(["status", "x", "--nope"])).toThrow();
  });

  it("parses durations with and without units", () => {
    expect(parseDuration("45m")).toBe(45 * 60_000);
    expect(parseDuration("90d")).toBe(90 * 86_400_000);
    expect(parseDuration("500ms")).toBe(500);
    expect(parseDuration("10", "s")).toBe(10_000);
    expect(parseDuration("soon")).toBeNull();
  });

  it("strips goal frontmatter and keeps the body", () => {
    const goal = parseGoal("---\nname: nightly\nmodel: opencode/big\n---\nFix the tests\n");
    expect(goal).toEqual({ goal: "Fix the tests", name: "nightly", model: "opencode/big" });
  });

  it("refuses a goal over the server's 1 MB limit", () => {
    expect(() => parseGoal("x".repeat(1024 * 1024 + 1))).toThrow(/1 MB|1048576/);
  });
});

describe("demo mode", () => {
  it("isolates project, data, config, home, ports, and inherited credentials", () => {
    const { env, configDir, dataDir } = createDemoEnvironment("/tmp/graphview-demo-test", {
      HOME: "/home/real-user", XDG_CONFIG_HOME: "/home/real-user/.config", GRAPHVIEW_CONFIG_DIR: "/home/real-user/.config/graphview",
      ANTHROPIC_API_KEY: "secret", OPENAI_API_KEY: "secret", GRAPHVIEW_TOKEN: "secret", PATH: "/usr/bin",
    });
    expect(env).toMatchObject({
      PROJECT_DIR: "/tmp/graphview-demo-test", GRAPHVIEW_DATA_DIR: dataDir, GRAPHVIEW_CONFIG_DIR: configDir,
      GRAPHVIEW_DEMO: "1", GRAPHVIEW_TAILSCALE: "0", PORT: "0", HOME: "/tmp/graphview-demo-test",
      XDG_CONFIG_HOME: configDir, XDG_DATA_HOME: dataDir, PATH: "/usr/bin",
    });
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("GRAPHVIEW_TOKEN");
    expect(env.GRAPHVIEW_CONFIG_DIR).not.toContain("/home/real-user");
  });

  it("removes its temporary project after the child finishes", async () => {
    let isolated = "";
    await expect(withDemoTempDir(async (dir) => {
      isolated = dir;
      return 17;
    })).resolves.toBe(17);
    expect(existsSync(isolated)).toBe(false);
  });

  it("forwards SIGINT to the child and removes the temporary project after it exits", async () => {
    const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
    child.kill = vi.fn();
    const signals = new EventEmitter();
    let isolated = "";
    await withDemoTempDir(async (dir) => {
      isolated = dir;
      const exit = waitForDemoChild(child as any, signals as any, vi.fn() as any);
      signals.emit("SIGINT");
      expect(child.kill).toHaveBeenCalledWith("SIGINT");
      child.emit("exit", 0);
      await expect(exit).resolves.toBe(130);
    });
    expect(existsSync(isolated)).toBe(false);
    expect(signals.listenerCount("SIGINT")).toBe(0);
    expect(signals.listenerCount("SIGTERM")).toBe(0);
  });

  it("force exits if a second termination signal arrives before shutdown", () => {
    const child = new EventEmitter() as EventEmitter & { kill: ReturnType<typeof vi.fn> };
    child.kill = vi.fn();
    const signals = new EventEmitter();
    const forceExit = vi.fn(() => { throw new Error("forced"); });
    waitForDemoChild(child as any, signals as any, forceExit as any);
    signals.emit("SIGTERM");
    expect(() => signals.emit("SIGTERM")).toThrow("forced");
    expect(forceExit).toHaveBeenCalledWith(143);
    child.emit("exit", null);
  });

  it("persists a git identity readable with no global git identity", async () => {
    await withDemoTempDir(async (dir) => {
      // Minimal parent env: isolated HOME holds no ~/.gitconfig and no GIT_* identity vars.
      const { env } = createDemoEnvironment(dir, { PATH: process.env.PATH });
      initializeDemoRepo(dir, env);
      const gitConfig = (key: string) => execFileSync("git", ["config", key], { cwd: dir, env, encoding: "utf8" }).trim();
      expect(gitConfig("user.name")).toBe("Graphview Demo");
      expect(gitConfig("user.email")).toBe("demo@example.invalid");
    });
  });

  it("gives --help and explicit subcommands precedence over --demo", async () => {
    const written: string[] = [];
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => { written.push(String(chunk)); return true; }) as never);
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    try {
      await expect(main(["--demo", "--help"])).resolves.toBe(EXIT.ok);
      await expect(main(["--demo", "help"])).resolves.toBe(EXIT.ok);
      expect(written.join("")).toContain("graphview --demo");
      written.length = 0;
      // validate (no file) is a fast usage error; starting the demo server instead would hang.
      await expect(main(["--demo", "validate"])).resolves.toBe(EXIT.usage);
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("registers the scripted faux provider only when demo mode is enabled", () => {
    const setProvider = vi.fn();
    registerDirectiveModels({ setProvider }, false);
    expect(setProvider).not.toHaveBeenCalled();
    registerDirectiveModels({ setProvider }, true);
    expect(setProvider).toHaveBeenCalledTimes(1);
    expect(setProvider.mock.calls[0]?.[0].id).toBe("faux");
  });
});

describe("exit contract", () => {
  it("maps terminal states to exit codes and reasons", () => {
    expect([exitCodeFor(live({ status: "done" })), exitReasonFor(live({ status: "done" }))]).toEqual([EXIT.ok, "done"]);
    const failed = live({ status: "done", nodes: { a: { status: "failed", conversationId: null } } });
    expect([exitCodeFor(failed), exitReasonFor(failed)]).toEqual([EXIT.error, "failed-node"]);
    const asked = live({ status: "done", inbox: [{ id: "1", node: "a", kind: "question", conversationId: 1, taskId: 1, text: "?", resolved: false }] });
    expect([exitCodeFor(asked), exitReasonFor(asked)]).toEqual([EXIT.needsInput, "needs-input"]);
    expect(exitCodeFor(live({ status: "paused" }))).toBe(EXIT.needsInput);
    expect(exitReasonFor(live({ status: "paused", budget: "stop" }))).toBe("budget-stop");
    expect(exitCodeFor(null)).toBe(EXIT.needsInput);
    expect(exitCodeFor(live({ status: "running" }), { proposalPending: true })).toBe(EXIT.needsInput);
    expect(exitReasonFor(live({ status: "running" }), { proposalPending: true })).toBe("proposal-pending");
  });

  it("is settled only once the run stopped or a proposal is pending", () => {
    expect(settled(live({ status: "running" }), false)).toBe(false);
    expect(settled(live({ status: "paused" }), false)).toBe(true);
    expect(settled(null, true)).toBe(true);
    // A draft graph is not settled: wait keeps polling until the run shows up.
    expect(settled(null, false)).toBe(false);
  });
});

describe("envelope", () => {
  it("is one schemaVersion 1 object with only the documented node fields", () => {
    const graph = {
      graph: null, draft: false, architect: true, proposal: null,
      live: live({ status: "done", finishedAt: "2026-01-01T00:00:00.000Z", nodes: { a: { status: "done", conversationId: 1, summary: "ok", workspaceDir: "/secret", attempt: 2 } } }),
    };
    const envelope = buildEnvelope("fake-task-id-0123", "demo", graph);
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      projectId: "fake-task-id-0123",
      graph: "demo",
      status: "done",
      exitReason: "done",
      nodes: { a: { status: "done", summary: "ok", attempt: 2 } },
      links: { export: "/api/v1/projects/fake-task-id-0123/graphs/demo/export" },
      finishedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(envelope.nodes.a).not.toHaveProperty("workspaceDir");
  });

  it("says unknown, not draft, when no view was ever read", () => {
    expect(buildEnvelope("fake-task-id-0123", "demo", null).status).toBe("unknown");
    expect(buildEnvelope("fake-task-id-0123", "demo", graphView({ draft: true, architect: true })).status).toBe("draft");
  });
});

const stubFetch = (handler: (url: string, init: RequestInit) => Response | Promise<Response>): typeof fetch =>
  (async (input: string | URL | Request, init?: RequestInit) => handler(String(input), init ?? {})) as typeof fetch;

describe("api client", () => {
  it("sends the bearer token and maps legacy errors to the exit contract", async () => {
    const seen: RequestInit[] = [];
    const api = new ApiClient({ url: "http://gv.test", token: "gv1_x_y", projectDir: "/tmp" }, stubFetch((_url, init) => {
      seen.push(init);
      return new Response(JSON.stringify({ errors: ["bad graph name"] }), { status: 400 });
    }));
    await expect(api.request("POST", "/api/v1/projects/fake-task-id-0123/graphs")).rejects.toMatchObject({ exitCode: EXIT.usage, message: "bad graph name" });
    expect(new Headers(seen[0]!.headers).get("authorization")).toBe("Bearer gv1_x_y");
  });

  it("maps v1 errors and auth statuses", async () => {
    const forbidden = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() =>
      new Response(JSON.stringify({ error: { code: "forbidden", message: "needs admin" } }), { status: 403 })));
    await expect(forbidden.request("POST", "/api/v1/projects/fake-task-id-0123/graphs")).rejects.toMatchObject({ exitCode: EXIT.auth, code: "forbidden" });
    const unreachable = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() => { throw new Error("connect ECONNREFUSED"); }));
    await expect(unreachable.request("GET", "/api/v1/health")).rejects.toMatchObject({ exitCode: EXIT.error, code: "unreachable" });
  });

  it("resolves a project id and registers an unknown directory once", async () => {
    const calls: string[] = [];
    const dir = "/tmp/graphview-cli-project";
    const id = projectId(dir);
    const existing = new ApiClient({ url: "http://gv.test", projectDir: dir }, stubFetch((url) => {
      calls.push(`GET ${url}`);
      return new Response(JSON.stringify([{ id, name: "p", path: dir, isDefault: false, missing: false }]), { status: 200 });
    }));
    await expect(resolveProjectId(existing, dir)).resolves.toBe(id);
    expect(calls).toEqual(["GET http://gv.test/api/projects"]);

    calls.length = 0;
    const fresh = new ApiClient({ url: "http://gv.test", projectDir: dir }, stubFetch((url, init) => {
      calls.push(`${init.method} ${url}`);
      if (url.endsWith("/api/projects") && init.method === "POST") return new Response(JSON.stringify({ id }), { status: 201 });
      return new Response("[]", { status: 200 });
    }));
    await expect(resolveProjectId(fresh, dir)).resolves.toBe(id);
    expect(calls).toEqual(["GET http://gv.test/api/projects", `POST http://gv.test/api/projects`]);
  });

  it("loads config: flags win over environment, then the files", async () => {
    const home = mkdtempSync(join(tmpdir(), "gv-cli-config-"));
    const previous = process.env.GRAPHVIEW_CONFIG_DIR;
    process.env.GRAPHVIEW_CONFIG_DIR = join(home, ".config", "graphview");
    try {
      const config = await loadConfig({ url: "http://flag.test/", project: "/tmp/x" }, { GRAPHVIEW_URL: "http://env.test", GRAPHVIEW_TOKEN: "env-token" }, "/tmp");
      expect(config.url).toBe("http://flag.test");
      expect(config.token).toBe("env-token");
      expect(config.projectDir).toBe("/tmp/x");
      const fromEnv = await loadConfig({}, { GRAPHVIEW_URL: "http://env.test" }, "/tmp");
      expect(fromEnv.url).toBe("http://env.test");
    } finally {
      if (previous === undefined) delete process.env.GRAPHVIEW_CONFIG_DIR;
      else process.env.GRAPHVIEW_CONFIG_DIR = previous;
    }
  });

  it("reads cli.json and cli-token from GRAPHVIEW_CONFIG_DIR, the same dir token commands write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gv-cli-configdir-"));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cli.json"), JSON.stringify({ url: "http://file.test" }));
    writeFileSync(join(dir, "cli-token"), "file-token\n");
    const previous = process.env.GRAPHVIEW_CONFIG_DIR;
    process.env.GRAPHVIEW_CONFIG_DIR = dir;
    try {
      const config = await loadConfig({}, {}, "/tmp");
      expect(config.url).toBe("http://file.test");
      expect(config.token).toBe("file-token");
    } finally {
      if (previous === undefined) delete process.env.GRAPHVIEW_CONFIG_DIR;
      else process.env.GRAPHVIEW_CONFIG_DIR = previous;
    }
  });

  it("keeps CliError codes intact", () => {
    const error = new CliError("conflict", "already running", EXIT.error);
    expect(error).toBeInstanceOf(Error);
    expect([error.code, error.exitCode]).toEqual(["conflict", EXIT.error]);
  });
});

const graphView = (over: Partial<GraphResponse> = {}): GraphResponse =>
  ({ graph: null, live: null, proposal: null, draft: false, architect: false, ...over });

describe("wait loops", () => {
  it("waitForProposal polls the project-scoped graph URL, not a doubled path", async () => {
    const seen: string[] = [];
    let calls = 0;
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch((url) => {
      seen.push(url);
      calls += 1;
      // Still drafting for two polls, then the Architect proposes.
      const body = calls < 3 ? graphView({ draft: true, architect: true }) : graphView({ proposal: { nodes: [] } });
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    const result = await waitForProposal(api, "fake-task-id-0123", "demo", 60_000, { pollMs: 1 });
    expect(result.timedOut).toBe(false);
    expect(seen).toEqual([
      "http://gv.test/api/v1/projects/fake-task-id-0123/graphs/demo",
      "http://gv.test/api/v1/projects/fake-task-id-0123/graphs/demo",
      "http://gv.test/api/v1/projects/fake-task-id-0123/graphs/demo",
    ]);
  });

  it("waitForProposal fails fast when the Architect turn ended without a proposal", async () => {
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() =>
      new Response(JSON.stringify(graphView({ draft: true, architect: true })), { status: 200 })));
    const states = [{ busy: true, last: "user" }, { busy: false, last: "ai" }];
    const result = await waitForProposal(api, "fake-task-id-0123", "demo", 10 * 60_000, {
      pollMs: 1,
      architectState: async () => states.shift() ?? { busy: false, last: "ai" },
    });
    expect([result.turnEnded, result.timedOut]).toEqual([true, false]);
  });

  it("waitForProposal keeps waiting while the turn has not started (idle, the user's goal is last)", async () => {
    let calls = 0;
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() => {
      calls += 1;
      const body = calls < 3 ? graphView({ draft: true, architect: true }) : graphView({ proposal: { nodes: [] } });
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    const result = await waitForProposal(api, "fake-task-id-0123", "demo", 60_000, {
      pollMs: 1,
      architectState: async () => ({ busy: false, last: "user" }),
    });
    expect(result.turnEnded).toBeUndefined();
    expect(result.graph.proposal).not.toBeNull();
  });

  it("waitForProposal times out on a graph that stays drafting", async () => {
    let clock = 0;
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() =>
      new Response(JSON.stringify(graphView({ draft: true, architect: true })), { status: 200 })));
    const result = await waitForProposal(api, "fake-task-id-0123", "demo", 5_000, { pollMs: 1_000, now: () => (clock += 3_000) });
    expect(result.timedOut).toBe(true);
  });

  it("waitForRun returns the run's terminal state with its exit code", async () => {
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() =>
      new Response(JSON.stringify(graphView({ live: live({ status: "done" }) })), { status: 200 })));
    const result = await waitForRun(api, "fake-task-id-0123", "demo", 1_000, { pollMs: 1 });
    expect([result.exitCode, result.exitReason]).toEqual([EXIT.ok, "done"]);
  });

  it("waitForRun keeps polling a draft graph (no run yet) until the run appears", async () => {
    let calls = 0;
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() => {
      calls += 1;
      const body = calls < 3 ? graphView() : graphView({ live: live({ status: "done" }) });
      return new Response(JSON.stringify(body), { status: 200 });
    }));
    const now = () => 0;
    const result = await waitForRun(api, "fake-task-id-0123", "demo", 60_000, { pollMs: 1, now });
    expect(calls).toBe(3);
    expect(result.exitReason).toBe("done");
  });

  it("waitForRun exits 124 on --timeout", async () => {
    let clock = 0;
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() =>
      new Response(JSON.stringify(graphView({ live: live({ status: "running" }) })), { status: 200 })));
    const result = await waitForRun(api, "fake-task-id-0123", "demo", 5_000, { pollMs: 1_000, now: () => (clock += 3_000) });
    expect([result.exitCode, result.exitReason]).toEqual([EXIT.timeout, "timeout"]);
  });

  it("waitForRun on abort detaches with the last known view, not a false draft", async () => {
    const controller = new AbortController();
    let calls = 0;
    const api = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch((_url, init) => {
      calls += 1;
      if (calls > 1) {
        // Second poll: hang like a real request, then reject when the wait loop aborts it.
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
        });
      }
      return new Response(JSON.stringify(graphView({ live: live({ status: "running" }) })), { status: 200 });
    }));
    setTimeout(() => controller.abort(), 10);
    const result = await waitForRun(api, "fake-task-id-0123", "demo", 60_000, { pollMs: 1, signal: controller.signal });
    expect([result.exitCode, result.exitReason]).toEqual([EXIT.detached, "detached"]);
    expect(result.graph?.live?.status).toBe("running");
    // The reviewer's case: the envelope must not claim the graph is a draft.
    const envelope = buildEnvelope("fake-task-id-0123", "demo", result.graph, { override: result.exitReason });
    expect(envelope).toMatchObject({ status: "running", exitReason: "detached" });
  });
});

describe("answer --task-id", () => {
  it("rejects empty and non-integer ids instead of sending 0", () => {
    expect(parseTaskId("7")).toBe(7);
    expect(parseTaskId(" 12 ")).toBe(12);
    expect(parseTaskId("0")).toBe(0);
    expect(() => parseTaskId("")).toThrow(/task-id/);
    expect(() => parseTaskId("  ")).toThrow(/task-id/);
    expect(() => parseTaskId("1.5")).toThrow(/task-id/);
    expect(() => parseTaskId("-1")).toThrow(/task-id/);
    expect(() => parseTaskId(undefined)).toThrow(/task-id/);
  });
});
