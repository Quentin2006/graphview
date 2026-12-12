import { describe, expect, it } from "vitest";
import { checkMcpServers, mcpServerConfigProblem } from "./mcp.ts";

const httpServer = { id: "docs", name: "Docs", enabled: true, scope: "both", transport: { kind: "http", url: "https://example.invalid/mcp" } };

describe("MCP settings validation", () => {
  it("accepts a valid HTTP server and preserves its config", () => {
    expect(checkMcpServers([httpServer])).toEqual({ ok: true, value: [httpServer] });
  });
  it("rejects duplicate ids, invalid URLs, and malformed stdio names", () => {
    expect(checkMcpServers([httpServer, httpServer]).ok).toBe(false);
    expect(mcpServerConfigProblem({ ...httpServer, transport: { kind: "http", url: "file:///tmp/x" } })).toMatch(/http or https/);
    expect(mcpServerConfigProblem({ ...httpServer, envNames: ["BAD-NAME"] })).toMatch(/valid names/);
  });
});
