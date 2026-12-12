/**
 * End-to-end tests of the CLI's command dispatch against a stub HTTP server: the real main.ts is
 * spawned as a child process, so exit codes, stdout and the requests it makes are the product's.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { projectId } from "../server/engine/paths.ts";

const MAIN = fileURLToPath(new URL("./main.ts", import.meta.url));

interface Seen {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

const PID = projectId("/tmp");

let server: Server | undefined;

/** Starts a stub server that answers through `route`, runs the CLI, and stops the server again. */
async function withServer(
  route: (seen: Seen, body: string) => { status?: number; json?: unknown; text?: string },
  args: string[],
  prepare?: (cwd: string) => void,
): Promise<{ result: Result; requests: Seen[] }> {
  const requests: Seen[] = [];
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += String(chunk); });
    req.on("end", () => {
      const seen = { method: req.method ?? "GET", path: req.url ?? "/", headers: req.headers };
      requests.push(seen);
      const answer = route(seen, body);
      res.writeHead(answer.status ?? 200, { "content-type": answer.text === undefined ? "application/json" : "text/plain" });
      res.end(answer.text ?? JSON.stringify(answer.json ?? {}));
    });
  });
  await new Promise<void>((ready) => server!.listen(0, "127.0.0.1", ready));
  const port = (server.address() as { port: number }).port;
  const cwd = mkdtempSync(join(tmpdir(), "gv-cli-main-"));
  writeFileSync(join(cwd, "goal.md"), "Fix the tests\n");
  prepare?.(cwd);
  const result = await new Promise<Result>((done) => {
    execFile(process.execPath, [MAIN, ...args], {
      cwd,
      env: { ...process.env, GRAPHVIEW_URL: `http://127.0.0.1:${port}`, GRAPHVIEW_CONFIG_DIR: join(cwd, "config"), GRAPHVIEW_TOKEN: "" },
    }, (error, stdout, stderr) => {
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });
  return { result, requests };
}

afterEach(async () => {
  if (server) await new Promise<void>((closed) => server!.close(() => closed()));
  server = undefined;
});

const live = (over: Record<string, unknown> = {}): Record<string, unknown> => ({ status: "running", nodes: {}, inbox: [], ...over });
const graph = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  ({ graph: null, live: null, proposal: null, draft: false, architect: false, ...over });
const projects = (): unknown[] => [{ id: PID, name: "p", path: "/tmp", isDefault: false, missing: false }];

describe("run", () => {
  it("waits for the proposal on the project-scoped URL (no doubled path) and stops at proposal-pending", async () => {
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      if (seen.method === "POST" && seen.path.endsWith("/graphs")) return { status: 201, json: { name: "demo" } };
      return { json: graph({ draft: true, architect: true, proposal: { nodes: [] } }) };
    }, ["run", "goal.md", "--name", "demo", "--project", "/tmp"]);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain("proposal-pending");
    expect(requests.map((r) => `${r.method} ${r.path}`)).toEqual([
      "GET /api/projects",
      "POST /api/v1/projects/" + PID + "/graphs",
      "GET /api/v1/projects/" + PID + "/graphs/demo",
    ]);
  });

  it("reports a finished --graph run instead of waiting", async () => {
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: graph({ live: live({ status: "finished" }) }) };
    }, ["run", "--graph", "demo", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("finished");
    expect(requests.some((r) => r.path.endsWith("/run"))).toBe(false);
  });

  it("approves, starts and waits for the primary run path", async () => {
    let approved = false;
    let started = false;
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      if (seen.method === "POST" && seen.path.endsWith("/graphs")) return { status: 201, json: { name: "demo" } };
      if (seen.method === "POST" && seen.path.endsWith("/proposal/approve")) { approved = true; return { json: { ok: true } }; }
      if (seen.method === "POST" && seen.path.endsWith("/run")) { started = true; return { json: { ok: true } }; }
      if (!approved) return { json: graph({ draft: true, architect: true, proposal: { nodes: [] } }) };
      return { json: graph({ live: live({ status: started ? "done" : "running" }) }) };
    }, ["run", "goal.md", "--name", "demo", "--approve-proposal", "--wait", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("done");
    const paths = requests.map((r) => `${r.method} ${r.path}`);
    expect(paths).toContain("POST /api/v1/projects/" + PID + "/graphs/demo/proposal/approve");
    expect(paths).toContain("POST /api/v1/projects/" + PID + "/graphs/demo/run");
  });

  it("fails fast, not on --proposal-timeout, when the Architect turn ends without a proposal", async () => {
    const { result } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      if (seen.method === "POST" && seen.path.endsWith("/graphs")) return { status: 201, json: { name: "demo" } };
      if (seen.path.endsWith("/architect/state")) return { json: { busy: false, last: "ai" } };
      return { json: graph({ draft: true, architect: true }) };
    }, ["run", "goal.md", "--name", "demo", "--proposal-timeout", "30m", "--project", "/tmp"]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("ended without a proposal");
  });

  it("attaches --name to an already-finished run instead of POSTing /run and exiting 1", async () => {
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      if (seen.method === "POST" && seen.path.endsWith("/graphs")) return { status: 409, json: { errors: ['graph "ci" already exists'] } };
      return { json: graph({ live: live({ status: "finished" }) }) };
    }, ["run", "goal.md", "--name", "ci", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("finished");
    expect(requests.some((r) => r.method === "POST" && r.path.endsWith("/run"))).toBe(false);
  });
});

describe("retry", () => {
  it("sends --allow-host, which the server gates host-risky retries on", async () => {
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: { ok: true } };
    }, ["retry", "demo", "n1", "--allow-host", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    const retry = requests.find((r) => r.path.endsWith("/nodes/n1/retry"));
    expect(retry?.headers["x-graphview-allow-host"]).toBe("1");
  });
});

describe("json output", () => {
  it("keeps --json when argument parsing fails", async () => {
    const { result } = await withServer(() => ({ json: {} }), ["--json", "status", "x", "--nope"]);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ schemaVersion: 1, error: { code: "validation" } });
    expect(result.stderr).toBe("");
  });

  it("wraps `runs --json` in the schemaVersion envelope", async () => {
    const { result } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: [{ name: "a", status: "running" }] };
    }, ["runs", "--json", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, runs: [{ name: "a", status: "running" }] });
  });

  it("wraps `pause --json` in the schemaVersion envelope", async () => {
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: { ok: true } };
    }, ["pause", "demo", "--json", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, graph: "demo", status: "paused" });
    expect(requests.some((r) => r.method === "POST" && r.path.endsWith("/run/pause"))).toBe(true);
  });

  it("wraps `resume --json` in the schemaVersion envelope", async () => {
    const { result, requests } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: { ok: true } };
    }, ["resume", "demo", "--json", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, graph: "demo", status: "resumed" });
    expect(requests.some((r) => r.method === "POST" && r.path.endsWith("/run"))).toBe(true);
  });

  it("wraps `retry --json` in the schemaVersion envelope", async () => {
    const { result } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: { ok: true } };
    }, ["retry", "demo", "n1", "--json", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, graph: "demo", node: "n1", status: "retry-requested" });
  });

  it("wraps `answer --json` in the schemaVersion envelope", async () => {
    const { result } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { json: { ok: true } };
    }, ["answer", "demo", "n1", "--task-id", "7", "--text", "hi", "--json", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, graph: "demo", node: "n1", taskId: 7, status: "answered" });
  });

  it("wraps `validate --json` in the schemaVersion envelope", async () => {
    const { result } = await withServer(() => ({ json: {} }), ["validate", "goal.md", "--json"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, valid: true, kind: "goal" });
  });

  it("wraps `export --json` in the schemaVersion envelope", async () => {
    const bundle = { graph: { name: "demo", nodes: [] }, nodes: {} };
    const { result } = await withServer((seen) => {
      if (seen.path === "/api/projects") return { json: projects() };
      return { text: JSON.stringify(bundle) };
    }, ["export", "demo", "--json", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, graph: "demo", export: bundle });
  });

  it("wraps `token revoke --json` in the schemaVersion envelope", async () => {
    const record = {
      id: "tok1", name: "ci", prefix: "gv1_aaaaaaaaaaaa", hash: "0".repeat(64),
      scopes: ["run"], projects: null, createdAt: "2026-01-01T00:00:00.000Z",
    };
    const { result } = await withServer(() => ({ json: {} }), ["token", "revoke", "tok1", "--json"], (cwd) => {
      mkdirSync(join(cwd, "config"), { recursive: true });
      writeFileSync(join(cwd, "config", "api-tokens.json"), JSON.stringify([record]));
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ schemaVersion: 1, revoked: "tok1" });
  });
});

describe("entry point", () => {
  it("does not run the CLI when main.ts is imported", async () => {
    const stdout = await new Promise<string>((done) => {
      execFile(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(pathToFileURL(MAIN).href)})`], (_error, out) => done(out));
    });
    expect(stdout).toBe("");
  });
});

describe("answer", () => {
  it("rejects an empty --task-id before sending anything", async () => {
    const { result, requests } = await withServer(() => ({ json: {} }), ["answer", "demo", "n1", "--task-id", "", "--text", "hi", "--project", "/tmp"]);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("task-id");
    expect(requests).toEqual([]);
  });
});

const runCli = (args: string[], options: { env?: NodeJS.ProcessEnv; timeout?: number } = {}): Promise<Result> =>
  new Promise((done) => {
    execFile(process.execPath, [MAIN, ...args], { env: { ...process.env, ...options.env }, timeout: options.timeout ?? 20_000 }, (error, stdout, stderr) => {
      done({ code: error ? ((error as { code?: number }).code ?? 1) : 0, stdout, stderr });
    });
  });

/** No ambient HOME or git identity, so anything that works had to configure itself locally. */
function isolatedEnv(root: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: join(root, "home"),
    XDG_CONFIG_HOME: join(root, "home", ".config"),
    XDG_DATA_HOME: join(root, "home", ".local", "share"),
    TMPDIR: join(root, "tmp"),
    GRAPHVIEW_TAILSCALE: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(root, "home", ".gitconfig"),
    GIT_CONFIG_SYSTEM: "/dev/null",
  };
  for (const key of Object.keys(env)) if (/^GIT_(AUTHOR|COMMITTER)_/.test(key)) delete env[key];
  return env;
}

describe("demo", () => {
  it("--help wins over --demo", async () => {
    const result = await runCli(["--demo", "--help"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Usage:");
    expect(result.stdout).toContain("--demo");
  });

  it("still rejects an unknown subcommand when --demo is passed", async () => {
    const result = await runCli(["--demo", "bogus"], { timeout: 15_000 });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('unknown command "bogus"');
  });

  it("runs a graph with an isolated HOME and removes the temp project on SIGINT", async () => {
    const root = mkdtempSync(join(tmpdir(), "gv-demo-test-"));
    mkdirSync(join(root, "home"), { recursive: true });
    mkdirSync(join(root, "tmp"), { recursive: true });
    writeFileSync(join(root, "goal.md"), "Create a small welcome page\n");
    const env = isolatedEnv(root);
    const demo = spawn(process.execPath, [MAIN, "--demo", "--port", "0"], { cwd: root, env });
    let stdout = "";
    let stderr = "";
    demo.stdout.on("data", (chunk) => { stdout += String(chunk); });
    demo.stderr.on("data", (chunk) => { stderr += String(chunk); });
    const exited = new Promise<number | null>((done) => demo.on("exit", (code) => done(code)));
    try {
      const port = await new Promise<string>((ready, fail) => {
        const inspect = (): void => {
          const match = /Graphview server on http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
          if (match) { clearTimeout(timer); ready(match[1]!); }
        };
        const timer = setTimeout(() => fail(new Error(`demo did not start:\n${stdout}\n${stderr}`)), 45_000);
        demo.stdout.on("data", inspect);
        demo.on("exit", (code) => { clearTimeout(timer); fail(new Error(`demo exited early (${code}):\n${stdout}\n${stderr}`)); });
      });
      expect(stdout).toContain("Graphview DEMO mode");

      // The temp project carries its own git identity, so the run works with no global config.
      const repo = readdirSync(join(root, "tmp")).find((name) => name.startsWith("graphview-demo-"))!;
      const project = join(root, "tmp", repo);
      const identity = spawnSync("git", ["-C", project, "var", "GIT_AUTHOR_IDENT"], { env, encoding: "utf8" });
      expect(identity.status, identity.stderr).toBe(0);
      expect(identity.stdout).toContain("Graphview Demo");

      const args = ["run", join(root, "goal.md"), "--name", "welcome", "--approve-proposal", "--allow-host", "--wait", "--project", project, "--url", `http://127.0.0.1:${port}`, "--json"];
      const runOptions = { env: { ...env, GRAPHVIEW_CONFIG_DIR: join(root, "client-config") }, timeout: 60_000 };
      let run = await runCli(args, runOptions);
      // The CLI can race the Architect's fast faux turn (graph polled before the proposal, turn state
      // polled after it). A second run attaches to the same graph, finds the stored proposal and proceeds.
      for (let attempt = 0; attempt < 2 && run.code === 3; attempt++) run = await runCli(args, runOptions);
      expect(run.code, `${run.stdout}\n${run.stderr}\n--- demo ---\n${stdout}\n${stderr}`).toBe(0);
      expect(existsSync(join(project, "index.html"))).toBe(true);

      demo.kill("SIGINT");
      expect(await exited).toBe(130);
      expect(readdirSync(join(root, "tmp")).filter((name) => name.startsWith("graphview-demo-"))).toEqual([]);
    } finally {
      if (demo.exitCode === null && demo.signalCode === null) demo.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
