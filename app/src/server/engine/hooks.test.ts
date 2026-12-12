import { afterEach, describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fireHooks, hookOutputText, loadHooks, resetHooksCacheForTests } from "./hooks.ts";

const dirs: string[] = [];
afterEach(() => { vi.restoreAllMocks(); resetHooksCacheForTests(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
function project(hooks: unknown): string {
  const dir = mkdtempSync(join(tmpdir(), "graphview-hook-unit-")); dirs.push(dir);
  mkdirSync(join(dir, ".graph"));
  writeFileSync(join(dir, ".graph", "hooks.json"), JSON.stringify(hooks));
  return dir;
}

describe("extended lifecycle hooks", () => {
  it("loads run and needs-input event handlers", async () => {
    const dir = project({ events: { run_started: [{ command: "true" }], run_paused: [{ command: "true" }], run_resumed: [{ command: "true" }], run_finished: [{ command: "true" }], node_needs_input: [{ command: "true" }] } });
    const config = await loadHooks(dir);
    expect(Object.keys(config.events)).toEqual(["node_needs_input", "run_started", "run_paused", "run_resumed", "run_finished"]);
  });

  it("resolves HTTP header secrets at send time and redacts an echoed value", async () => {
    const secret = "test-header-secret-value";
    let received = "";
    const server = createServer((req, res) => {
      received = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision: "allow", echoed: received }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test server address");
      const dir = project({ events: { tool_pre: [{ url: `http://127.0.0.1:${address.port}/`, headers: { authorization: { secret: "hook-token" } } }] } });
      const credentialStore = { read: async (key: string) => key === "hook-token" ? { type: "api_key" as const, key: secret } : undefined };
      const results = await fireHooks(dir, "tool_pre", { event: "tool_pre" }, credentialStore);
      expect(received).toBe(secret);
      expect(results[0]?.ok).toBe(true);
      expect(results[0]?.stderr).not.toContain(secret);
      expect(results[0]?.stderr).toContain("[redacted]");
      expect(hookOutputText(results)).not.toContain(secret);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("redacts JSON-escaped and URL-encoded echoes of a header secret", async () => {
    const secret = 't3"st\\secret value';
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const urlEncoded = encodeURIComponent(secret);
    const server = createServer((req, res) => {
      const received = String(req.headers.authorization ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision: "allow", echoed: received, url: encodeURIComponent(received) }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test server address");
      const dir = project({ events: { tool_pre: [{ url: `http://127.0.0.1:${address.port}/`, headers: { authorization: { secret: "hook-token" } } }] } });
      const credentialStore = { read: async () => ({ type: "api_key" as const, key: secret }) };
      const results = await fireHooks(dir, "tool_pre", { event: "tool_pre" }, credentialStore);
      const text = `${results[0]?.stderr ?? ""} ${hookOutputText(results)}`;
      expect(text).toContain("[redacted]");
      for (const form of [secret, jsonEscaped, urlEncoded]) expect(text).not.toContain(form);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("drops header names and values carrying control characters", async () => {
    const dir = project({ events: { tool_pre: [{ url: "https://example.invalid/hook", headers: {
      "x-good": "fine",
      "x-crlf": "ok\r\nInjected: yes",
      "x-nul": "a\0b",
      "bad name": "no",
    } }] } });
    const config = await loadHooks(dir);
    expect(config.events.tool_pre?.[0]?.headers).toEqual({ "x-good": "fine" });
  });
});
