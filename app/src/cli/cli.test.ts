import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCliArgs, parseDuration, parseGoal } from "./args.ts";
import {
  ApiClient, buildEnvelope, CliError, EXIT, exitCodeFor, exitReasonFor, isTerminal, loadConfig, resolveProjectId,
} from "./client.ts";
import { projectId } from "../server/engine/paths.ts";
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

  it("keeps waiting only while the run is running", () => {
    expect(isTerminal(live({ status: "running" }))).toBe(false);
    expect(isTerminal(live({ status: "paused" }))).toBe(true);
    expect(isTerminal(null)).toBe(true);
  });
});

describe("envelope", () => {
  it("is one schemaVersion 1 object with only the documented node fields", () => {
    const graph = {
      graph: null, draft: false, architect: true, proposal: null,
      live: live({ status: "done", finishedAt: "2026-01-01T00:00:00.000Z", nodes: { a: { status: "done", conversationId: 1, summary: "ok", workspaceDir: "/secret", attempt: 2 } } }),
    };
    const envelope = buildEnvelope("0123456789abcdef", "demo", graph);
    expect(envelope).toMatchObject({
      schemaVersion: 1,
      projectId: "0123456789abcdef",
      graph: "demo",
      status: "done",
      exitReason: "done",
      nodes: { a: { status: "done", summary: "ok", attempt: 2 } },
      links: { export: "/api/v1/projects/0123456789abcdef/graphs/demo/export" },
      finishedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(envelope.nodes.a).not.toHaveProperty("workspaceDir");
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
    await expect(api.request("POST", "/api/v1/projects/0123456789abcdef/graphs")).rejects.toMatchObject({ exitCode: EXIT.usage, message: "bad graph name" });
    expect(new Headers(seen[0]!.headers).get("authorization")).toBe("Bearer gv1_x_y");
  });

  it("maps v1 errors and auth statuses", async () => {
    const forbidden = new ApiClient({ url: "http://gv.test", projectDir: "/tmp" }, stubFetch(() =>
      new Response(JSON.stringify({ error: { code: "forbidden", message: "needs admin" } }), { status: 403 })));
    await expect(forbidden.request("POST", "/api/v1/projects/0123456789abcdef/graphs")).rejects.toMatchObject({ exitCode: EXIT.auth, code: "forbidden" });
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
    const config = await loadConfig({ url: "http://flag.test/", project: "/tmp/x" }, { GRAPHVIEW_URL: "http://env.test", GRAPHVIEW_TOKEN: "env-token" }, home, "/tmp");
    expect(config.url).toBe("http://flag.test");
    expect(config.token).toBe("env-token");
    expect(config.projectDir).toBe("/tmp/x");
    const fromEnv = await loadConfig({}, { GRAPHVIEW_URL: "http://env.test" }, home, "/tmp");
    expect(fromEnv.url).toBe("http://env.test");
  });

  it("keeps CliError codes intact", () => {
    const error = new CliError("conflict", "already running", EXIT.error);
    expect(error).toBeInstanceOf(Error);
    expect([error.code, error.exitCode]).toEqual(["conflict", EXIT.error]);
  });
});
