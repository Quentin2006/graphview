import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "./app.ts";

let projectDir = "";
afterEach(async () => {
  if (projectDir) await rm(projectDir, { recursive: true, force: true });
  projectDir = "";
});

describe("GET /api/check-suggestions", () => {
  it("returns inferred checks for the configured project", async () => {
    projectDir = await mkdtemp(join(tmpdir(), "graphview-check-api-"));
    await writeFile(join(projectDir, "pom.xml"), "");
    const response = await createApp({ projectDir }).request("/api/check-suggestions");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ suggestions: ["mvn test"] });
  });
});
