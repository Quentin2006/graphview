import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  forgetSecretValues, loadEnvLayers, nodeEnvFor, parseEnv, readSecretStore, redactKnownSecretValues,
  redactKnownSecretValuesDeep, removeSecret, secretNames, secretStoreMode, secretsPath, setSecret,
} from "./secrets.ts";
import { projectDataDir } from "./paths.ts";

const VALUE = "sk-test-EXAMPLE-1234567890";
let projectDir: string;
let dataDir: string;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "gv-secrets-project-"));
  dataDir = mkdtempSync(join(tmpdir(), "gv-secrets-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
  forgetSecretValues();
});

afterEach(() => {
  forgetSecretValues();
  delete process.env.GRAPHVIEW_DATA_DIR;
  rmSync(projectDir, { recursive: true, force: true });
  rmSync(dataDir, { recursive: true, force: true });
});

describe("project secret store", () => {
  it("stores values outside the repo with mode 0600 and returns names only", () => {
    expect(setSecret(projectDir, "DEPLOY_TOKEN", VALUE)).toBeNull();
    const file = secretsPath(projectDir);
    expect(file.startsWith(projectDataDir(projectDir))).toBe(true);
    expect(file.startsWith(projectDir)).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(secretStoreMode(projectDir)).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ DEPLOY_TOKEN: VALUE });
    expect(readSecretStore(projectDir)).toEqual({ DEPLOY_TOKEN: VALUE });
    expect(secretNames(projectDir)).toEqual(["DEPLOY_TOKEN"]);
  });

  it("validates names and values and drops malformed stored entries", () => {
    expect(setSecret(projectDir, "not a name", "x")).toMatch(/environment variable names/);
    expect(setSecret(projectDir, "1BAD", "x")).toMatch(/environment variable names/);
    expect(setSecret(projectDir, "OK", "")).toMatch(/must not be empty/);
    expect(setSecret(projectDir, "OK", "two\nlines")).toMatch(/single line/);
    expect(setSecret(projectDir, "OK", "a\0b")).toMatch(/single line/);
    mkdirSync(projectDataDir(projectDir), { recursive: true });
    writeFileSync(secretsPath(projectDir), JSON.stringify({ GOOD: "v", "bad-name": "v", NUM: 3 }));
    expect(readSecretStore(projectDir)).toEqual({ GOOD: "v" });
  });

  it("removes a secret and reports whether it existed", () => {
    setSecret(projectDir, "A", "one");
    expect(removeSecret(projectDir, "A")).toBe(true);
    expect(removeSecret(projectDir, "A")).toBe(false);
    expect(readSecretStore(projectDir)).toEqual({});
  });
});

describe("layered env files", () => {
  const write = (rel: string, text: string) => {
    mkdirSync(dirname(join(projectDir, rel)), { recursive: true });
    writeFileSync(join(projectDir, rel), text);
  };

  it("parses dotenv syntax and reports malformed lines", () => {
    const { values, errors } = parseEnv([
      "# comment", "export A=1", "B='two words'", "C=\"a\\tb\"", "D=plain # trailing",
      "bad name=x", "E=", "",
    ].join("\n"));
    expect(values).toEqual({ A: "1", B: "two words", C: "a\tb", D: "plain" });
    expect(errors).toHaveLength(2); // the malformed name and the empty value
  });

  it("merges .env < .env.graphview < the graph override", () => {
    write(".env", "SHARED=base\nONLY_BASE=1\n");
    write(".env.graphview", "SHARED=middle\nONLY_MIDDLE=2\n");
    write(".graph/g/env", "SHARED=graph\nONLY_GRAPH=3\n");
    expect(loadEnvLayers(projectDir, "g")).toEqual({ SHARED: "graph", ONLY_BASE: "1", ONLY_MIDDLE: "2", ONLY_GRAPH: "3" });
    // Without the graph layer the middle file still wins over .env.
    expect(loadEnvLayers(projectDir, "other")).toEqual({ SHARED: "middle", ONLY_BASE: "1", ONLY_MIDDLE: "2" });
  });
});

describe("per-node scoping", () => {
  it("injects only the secrets the node declares, and never fails on a missing name", () => {
    setSecret(projectDir, "A", "value-a");
    setSecret(projectDir, "B", "value-b");
    mkdirSync(join(projectDir, ".graph", "g"), { recursive: true });
    writeFileSync(join(projectDir, ".env"), "LAYER=yes\nA=from-layer\n");
    const env = nodeEnvFor(projectDir, { name: "g" }, { secrets: ["A", "MISSING"] });
    expect(env.vars).toEqual({ LAYER: "yes", A: "value-a" });
    expect(env.missing).toEqual(["MISSING"]);
    // B reaches no node that did not declare it; A's stored value is remembered for redaction.
    expect(env.vars.B).toBeUndefined();
    expect(redactKnownSecretValues(`a is ${"value-a"}`)).toBe("a is [redacted]");
  });
});

describe("known-secret redaction", () => {
  it("scrubs the raw value and its JSON, URL and base64 encodings", () => {
    setSecret(projectDir, "TOKEN", VALUE);
    const json = JSON.stringify(VALUE).slice(1, -1);
    const url = encodeURIComponent(VALUE);
    const b64 = Buffer.from(VALUE).toString("base64");
    const b64url = Buffer.from(VALUE).toString("base64url");
    const text = `raw ${VALUE} json ${json} url ${url} b64 ${b64} b64url ${b64url}`;
    const out = redactKnownSecretValues(text);
    for (const form of [VALUE, json, url, b64, b64url]) expect(out).not.toContain(form);
    expect(out.match(/\[redacted\]/g)?.length).toBeGreaterThanOrEqual(5);
  });

  it("redacts deep structures and stops after forget", () => {
    setSecret(projectDir, "TOKEN", VALUE);
    const input = { summary: `used ${VALUE}`, list: [VALUE, 3], ok: true };
    expect(redactKnownSecretValuesDeep(input)).toEqual({ summary: "used [redacted]", list: ["[redacted]", 3], ok: true });
    forgetSecretValues();
    expect(redactKnownSecretValues(VALUE)).toBe(VALUE);
  });
});
