/**
 * End-to-end tests of the CLI's command dispatch against a stub HTTP server: the real main.ts is
 * spawned as a child process, so exit codes, stdout and the requests it makes are the product's.
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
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

describe("resume", () => {
  it("sends {force:true} with --force, which overrides run-preflight warnings", async () => {
    let runBody = "";
    const { result } = await withServer((seen, body) => {
      if (seen.path === "/api/projects") return { json: projects() };
      if (seen.path.endsWith("/run")) runBody = body;
      return { json: { ok: true } };
    }, ["resume", "demo", "--force", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(JSON.parse(runBody)).toEqual({ force: true });
  });

  it("sends no body without --force", async () => {
    let runBody = "unset";
    const { result } = await withServer((seen, body) => {
      if (seen.path === "/api/projects") return { json: projects() };
      if (seen.path.endsWith("/run")) runBody = body;
      return { json: { ok: true } };
    }, ["resume", "demo", "--project", "/tmp"]);
    expect(result.code).toBe(0);
    expect(runBody).toBe("");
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
