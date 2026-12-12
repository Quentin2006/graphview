// MCP settings: per-entry tolerance when parsing, persistence of what survives, and the credential helpers.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  FileCredentialStore, mcpCredentialKey, readMcpServerSecrets, readMcpServerToken, writeMcpServerSecrets, writeMcpServerToken,
} from "./credentials.ts";
import { parseSettings, SettingsService } from "./settings.ts";

const good = { id: "docs", name: "Docs", enabled: true, scope: "both", transport: { kind: "http", url: "https://example.invalid/mcp" } };
const stdio = { id: "repo", name: "Repo", enabled: false, scope: "nodes", transport: { kind: "stdio", command: "npx", args: ["-y", "mcp-repo"] }, envNames: ["GITHUB_TOKEN"], timeoutSec: 30 };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gv-mcp-")); });
afterEach(() => { delete process.env.GRAPHVIEW_CONFIG_DIR; });

const path = () => join(dir, "settings.json");
const store = () => new FileCredentialStore(join(dir, "credentials.json"));

describe("MCP settings parsing", () => {
  it("keeps the valid servers when one entry is invalid", () => {
    const { settings } = parseSettings(JSON.stringify({ mcpServers: [good, { ...stdio, id: "Bad Id" }, stdio] }));
    expect(settings.mcpServers).toEqual([good, stdio]);
  });
  it("drops a server carrying secret-like fields", () => {
    const { settings } = parseSettings(JSON.stringify({ mcpServers: [{ ...good, env: { TOKEN: "secret" } }, stdio] }));
    expect(settings.mcpServers).toEqual([stdio]);
  });
  it("parses mcpServer and ignores it when it carries anything else", () => {
    expect(parseSettings(JSON.stringify({ mcpServer: { enabled: false } })).settings.mcpServer).toEqual({ enabled: false });
    expect(parseSettings(JSON.stringify({ mcpServer: { enabled: true, token: "secret" } })).settings.mcpServer).toBeUndefined();
    expect(parseSettings(JSON.stringify({ mcpServer: { enabled: "yes" } })).settings.mcpServer).toBeUndefined();
  });
  it("persists the surviving servers on the next write, never the invalid entry", async () => {
    writeFileSync(path(), JSON.stringify({ mcpServers: [good, { ...stdio, transport: { kind: "http", url: "file:///x" } }], mcpServer: { enabled: true } }));
    const svc = new SettingsService({ models: createModels() as never, store: store(), path: path() });
    expect(svc.get().mcpServers).toEqual([good]);
    await svc.update({ hostReview: "auto" });
    const saved = JSON.parse(readFileSync(path(), "utf8"));
    expect(saved.mcpServers).toEqual([good]);
    expect(saved.mcpServer).toEqual({ enabled: true });
    expect(JSON.stringify(saved)).not.toContain("file:///x");
  });
});

describe("MCP credential helpers", () => {
  it("round-trips env and header secrets per server, and clears them", async () => {
    const s = store();
    await writeMcpServerSecrets(s, "docs", { headers: { Authorization: "Bearer a" } });
    await writeMcpServerSecrets(s, "repo", { env: { GITHUB_TOKEN: "ghp_x" } });
    expect(await readMcpServerSecrets(s, "docs")).toEqual({ headers: { Authorization: "Bearer a" } });
    expect(await readMcpServerSecrets(s, "repo")).toEqual({ env: { GITHUB_TOKEN: "ghp_x" } });
    await writeMcpServerSecrets(s, "repo", { env: { GITHUB_TOKEN: "ghp_y" }, headers: { "X-Trace": "t" } });
    expect(await readMcpServerSecrets(s, "repo")).toEqual({ env: { GITHUB_TOKEN: "ghp_y" }, headers: { "X-Trace": "t" } });
    await writeMcpServerSecrets(s, "repo", null);
    expect(await readMcpServerSecrets(s, "repo")).toBeUndefined();
    expect(await readMcpServerSecrets(s, "missing")).toBeUndefined();
  });
  it("keys each server separately and never stores secrets in settings.json", async () => {
    const s = store();
    await writeMcpServerSecrets(s, "docs", { env: { TOKEN: "secret" } });
    expect(mcpCredentialKey("docs")).toBe("mcp:docs");
    expect(await s.read("mcp:docs")).toMatchObject({ type: "api_key", env: { TOKEN: "secret" } });
    expect(await readMcpServerSecrets(s, "repo")).toBeUndefined();
    const svc = new SettingsService({ models: createModels() as never, store: s, path: path() });
    await svc.update({ hostReview: "ask" });
    expect(readFileSync(path(), "utf8")).not.toContain("secret");
  });
  it("round-trips the MCP server token and clears it", async () => {
    const s = store();
    expect(await readMcpServerToken(s)).toBeUndefined();
    await writeMcpServerToken(s, "tok");
    expect(await readMcpServerToken(s)).toBe("tok");
    await writeMcpServerToken(s, null);
    expect(await readMcpServerToken(s)).toBeUndefined();
  });
});
