import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  forgetSecretValues, loadEnvLayers, nodeEnvFor, parseEnv, readSecretStore, redactKnownSecretValues,
  redactKnownSecretValuesDeep, rememberEnvLayerValues, removeSecret, secretNames, secretStoreMode,
  secretsPath, setSecret, sweepNodeEnvFiles,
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

  it("treats reserved JS property names as ordinary env names", () => {
    const reserved = ["__proto__", "constructor", "toString"];
    for (const name of reserved) expect(setSecret(projectDir, name, `value-of-${name}`)).toBeNull();
    expect(secretNames(projectDir)).toEqual([...reserved].sort());
    const env = nodeEnvFor(projectDir, { name: "g" }, { secrets: reserved });
    expect(env.missing).toEqual([]);
    for (const name of reserved) expect(env.vars[name]).toBe(`value-of-${name}`);
    // A name that was never stored is missing, not inherited from Object.prototype.
    expect(nodeEnvFor(projectDir, { name: "g" }, { secrets: ["valueOf"] })).toMatchObject({ missing: ["valueOf"] });
    expect(removeSecret(projectDir, "toString")).toBe(true);
    expect(removeSecret(projectDir, "toString")).toBe(false);
    // A dotenv line with a reserved name is a plain entry too.
    const parsed = parseEnv("__proto__=layered\n").values;
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(parsed["__proto__"]).toBe("layered");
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

  it("remembers every layered value for redaction, since every node receives it", () => {
    write(".env", "LAYER_TOKEN=layer-value-123456\n");
    write(".graph/g/env", "GRAPH_TOKEN=graph-value-abcdef\n");
    loadEnvLayers(projectDir, "g");
    expect(redactKnownSecretValues("a layer-value-123456 b graph-value-abcdef")).toBe("a [redacted] b [redacted]");
  });

  it("remembers layer and container.env values at startup, before any node runs", () => {
    write(".env", "FROM_DOT_ENV=startup-value-111\n");
    write(".graph/g/env", "FROM_GRAPH_ENV=startup-value-222\n");
    write(".graph/container.env", "FROM_CONTAINER_ENV=startup-value-333\n");
    forgetSecretValues();
    rememberEnvLayerValues(projectDir);
    expect(redactKnownSecretValues("startup-value-111 startup-value-222 startup-value-333"))
      .toBe("[redacted] [redacted] [redacted]");
  });

  it("sweeps stale per-exec env files left by a crash", () => {
    const envDir = join(dataDir, "node-env");
    mkdirSync(envDir, { recursive: true });
    writeFileSync(join(envDir, "123-abc.env"), "TOKEN=stale\n");
    writeFileSync(join(envDir, "123-def.env"), "TOKEN=stale\n");
    sweepNodeEnvFiles(dataDir);
    expect(readdirSync(envDir)).toEqual([]);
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

  it("scrubs newline, unpadded and embedded base64, hex (both cases), lowercase URL and unicode escapes", () => {
    const SHORT = "abcd";
    setSecret(projectDir, "TOKEN", VALUE);
    setSecret(projectDir, "SHORT", SHORT);
    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    const forms = [
      b64(`${VALUE}\n`), // echo $TOKEN | base64
      b64(VALUE).replace(/=+$/, ""), // padding-stripped
      b64(`Bearer ${VALUE}`), // a secret inside a larger encoded string
      Buffer.from(`user:${VALUE}`, "utf8").toString("base64url"),
      Buffer.from(VALUE, "utf8").toString("hex"),
      Buffer.from(VALUE, "utf8").toString("hex").toUpperCase(),
      encodeURIComponent(VALUE).replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
      VALUE.split("").map((c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join(""),
      Buffer.from(SHORT, "utf8").toString("base64url"), // a short value's 6-char encoding
    ];
    for (const form of forms) expect(redactKnownSecretValues(`x ${form} y`), form).toBe("x [redacted] y");
  });

  it("redacts deep structures and stops after forget", () => {
    setSecret(projectDir, "TOKEN", VALUE);
    const input = { summary: `used ${VALUE}`, list: [VALUE, 3], ok: true };
    expect(redactKnownSecretValuesDeep(input)).toEqual({ summary: "used [redacted]", list: ["[redacted]", 3], ok: true });
    forgetSecretValues();
    expect(redactKnownSecretValues(VALUE)).toBe(VALUE);
  });
});
