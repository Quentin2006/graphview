import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Q-41: docs/testing-matrix.md claimed POST /api/models/refresh was absent (404)
// and refreshModels() was only a local reload; both contradict the code + tests.
const doc = readFileSync(new URL("../../../docs/testing-matrix.md", import.meta.url), "utf8");
const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

describe("testing-matrix model-refresh row vs the code", () => {
  it("does not claim the server endpoint is missing", () => {
    expect(doc).not.toContain("APP-MODELS-REFRESH-ENDPOINT-MISSING");
    expect(doc).not.toMatch(/models\/refresh[^.]*\b(absent|missing)\b/i);
    expect(doc).not.toContain("reports 404");
    expect(doc).not.toContain("missing server model-refresh endpoint");
    expect(doc).not.toContain("only a local cache reload");
  });

  it("documents the endpoint, its test, and the client POST-then-reload", () => {
    expect(doc).toContain("POST /api/models/refresh");
    expect(doc).toContain("model-refresh.test.ts");
    expect(doc).toContain("refreshModels()");
  });

  it("matches the sources it cites", () => {
    expect(read("./settings-api.ts")).toContain('api.post("/models/refresh"');
    expect(read("./model-refresh.test.ts")).toContain('"/api/models/refresh"');
    expect(read("../client/settingsApi.ts")).toContain('send("POST", "/api/models/refresh"');
  });
});
