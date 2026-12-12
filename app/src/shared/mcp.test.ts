import { describe, expect, it } from "vitest";
import { checkMcpServers, mcpServerConfigProblem } from "./mcp.ts";

const httpServer = { id: "docs", name: "Docs", enabled: true, scope: "both", transport: { kind: "http", url: "https://example.invalid/mcp" } };
const stdioServer = { id: "repo", name: "Repo", enabled: true, scope: "nodes", transport: { kind: "stdio", command: "npx", args: ["-y", "mcp-repo"] }, envNames: ["GITHUB_TOKEN"] };

describe("MCP settings validation", () => {
  it("accepts a valid HTTP server and preserves its config", () => {
    expect(checkMcpServers([httpServer])).toEqual({ ok: true, value: [httpServer], errors: [] });
  });
  it("rejects duplicate ids, invalid URLs, and malformed stdio names", () => {
    expect(checkMcpServers([httpServer, httpServer]).errors).toMatchObject([expect.stringMatching(/used twice/)]);
    expect(mcpServerConfigProblem({ ...httpServer, transport: { kind: "http", url: "file:///tmp/x" } })).toMatch(/http or https/);
    expect(mcpServerConfigProblem({ ...stdioServer, envNames: ["BAD-NAME"] })).toMatch(/valid names/);
  });
  it("keeps the valid entries when one is invalid, and reports the bad one", () => {
    const checked = checkMcpServers([httpServer, { ...stdioServer, id: "Bad Id" }, stdioServer]);
    expect(checked).toMatchObject({ ok: true, value: [httpServer, stdioServer] });
    expect(checked.ok && checked.errors).toHaveLength(1);
  });
  it("rejects unknown fields instead of cloning them into settings", () => {
    expect(mcpServerConfigProblem({ ...stdioServer, env: { TOKEN: "secret" } })).toMatch(/unknown field env/);
    expect(mcpServerConfigProblem({ ...httpServer, headers: { Authorization: "secret" } })).toMatch(/unknown field headers/);
    expect(mcpServerConfigProblem({ ...httpServer, transport: { kind: "http", url: "https://example.invalid/mcp", headers: { Authorization: "secret" } } })).toMatch(/unknown field headers/);
    expect(checkMcpServers([{ ...stdioServer, env: { TOKEN: "secret" } }])).toMatchObject({ ok: true, value: [] });
  });
  it("rejects URL userinfo and transport-mismatched secret names", () => {
    expect(mcpServerConfigProblem({ ...httpServer, transport: { kind: "http", url: "https://user:pass@example.invalid/mcp" } })).toMatch(/credential store/);
    expect(mcpServerConfigProblem({ ...httpServer, headerNames: ["Authorization"] })).toBeNull();
    expect(mcpServerConfigProblem({ ...stdioServer, headerNames: ["Authorization"] })).toMatch(/only for HTTP/);
    expect(mcpServerConfigProblem({ ...httpServer, envNames: ["TOKEN"] })).toMatch(/only for stdio/);
  });
  it("rejects a non-list", () => {
    expect(checkMcpServers(httpServer)).toEqual({ ok: false, errors: ["mcpServers must be a list"] });
  });
});
