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
      res.end(JSON.stringify({ decision: "deny", reason: received, echoed: received }));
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
      expect(results[0]?.deny).toContain("[redacted]");
      expect(results[0]?.deny).not.toContain(secret);
      expect(results[0]?.stderr).toBe("");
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
      expect(text.trim()).toBe("");
      for (const form of [secret, jsonEscaped, urlEncoded, Buffer.from(secret).toString("base64")]) expect(text).not.toContain(form);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("redacts +-encoded, double-JSON-escaped and base64-substring echoes of a header secret", async () => {
    const secret = 't3"st\\secret value';
    const user = `user:${secret}`;
    const forms = {
      plusEncoded: new URLSearchParams([["x", secret]]).toString().slice(2),
      doubleJson: JSON.stringify(JSON.stringify(secret)).slice(2, -2),
      basicAuth: Buffer.from(user).toString("base64"),
    };
    const server = createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ decision: "deny", reason: [forms.plusEncoded, forms.doubleJson, forms.basicAuth].join(" ") }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test server address");
      const dir = project({ events: { tool_pre: [{ url: `http://127.0.0.1:${address.port}/`, headers: { authorization: { secret: "hook-token" } } }] } });
      const results = await fireHooks(dir, "tool_pre", { event: "tool_pre" }, { read: async () => ({ type: "api_key" as const, key: secret }) });
      const deny = results[0]?.deny ?? "";
      for (const form of Object.values(forms)) expect(deny).not.toContain(form);
      expect(deny.match(/\[redacted\]/g)).toHaveLength(3);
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

  it("does not retain a non-2xx response body that echoes a secret", async () => {
    const secret = 'echo-"secret\\value';
    const server = createServer((req, res) => {
      const received = String(req.headers.authorization ?? "");
      res.writeHead(503, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: received, url: encodeURIComponent(received), base64: Buffer.from(received).toString("base64") }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test server address");
      const dir = project({ events: { tool_pre: [{ url: `http://127.0.0.1:${address.port}/`, headers: { authorization: { secret: "hook-token" } } }] } });
      const results = await fireHooks(dir, "tool_pre", {}, { read: async () => ({ type: "api_key" as const, key: secret }) });
      expect(results[0]).toMatchObject({ ok: false, status: 503, stderr: "" });
      expect(hookOutputText(results)).not.toContain(secret);
      expect(hookOutputText(results)).not.toContain(encodeURIComponent(secret));
      expect(hookOutputText(results)).not.toContain(Buffer.from(secret).toString("base64"));
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps missing-secret and credential-store failures value-free", async () => {
    const dir = project({ events: { tool_pre: [{ url: "http://127.0.0.1:1/hook", headers: {
      authorization: { secret: "hook-token" },
    } }] } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const read of [
      async () => undefined,
      async () => { throw new Error("credential backend failed"); },
    ]) {
      const results = await fireHooks(dir, "tool_pre", {}, { read });
      expect(results[0]?.ok).toBe(false);
      expect(results[0]?.error).toContain("hook-token");
      expect(results[0]?.stderr).toBe("");
      expect(hookOutputText(results)).not.toContain("credential backend failed");
      expect(warn.mock.calls.flat().join(" ")).not.toContain("credential backend failed");
    }
  });

  it("rejects a resolved secret with header control characters without exposing it", async () => {
    const dir = project({ events: { run_started: [{ url: "http://127.0.0.1:1/hook", headers: {
      authorization: { secret: "hook-token" },
    } }] } });
    const secret = "bad\r\nsecret";
    const results = await fireHooks(dir, "run_started", {}, {
      read: async () => ({ type: "api_key" as const, key: secret }),
    });
    expect(results[0]?.error).toContain("invalid control characters");
    expect(hookOutputText(results)).not.toContain(secret);
  });
});
