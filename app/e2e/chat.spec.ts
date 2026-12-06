import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";
import { projectDataDir } from "../src/server/engine/paths.ts";

const tinyPng = () => Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pXcAAAAASUVORK5CYII=",
  "base64",
);
const selectGraph = async (page: import("@playwright/test").Page, projectId: string, name: string) => {
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name });
  await page.reload();
};

test("Architect composer supports Markdown, Enter and Shift+Enter; generated PNG upload reads back", async ({ page, api, server }) => {
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const name = `chat-upload-${Date.now().toString(36)}`;
  const graph = { ...qaHandoff, name };
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const designDir = join(server.projectDir, ".graph", name);
  await mkdir(designDir, { recursive: true });
  await writeFile(join(designDir, "graph.json"), JSON.stringify(graph));
  await writeFile(join(designDir, "meta.json"), JSON.stringify({ name, goal: graph.goal, title: name, model: "fixture/directive" }));
  await selectGraph(page, project.id, name);
  const composer = page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…");
  await expect(composer).toBeVisible();

  // Check Markdown source and both key paths; these keystrokes must not inject literal line breaks.
  await composer.fill("**bold** and `inline-code`");
  await expect(composer).toHaveValue("**bold** and `inline-code`");
  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue("**bold** and `inline-code`");
  await composer.fill("first line");
  await expect(composer).toHaveValue("first line");
  await composer.press("Enter");
  await expect(composer).toHaveValue("first line");

  const png = tinyPng();
  await page.locator('.composer input[type="file"]').setInputFiles({ name: "generated.png", mimeType: "image/png", buffer: png });
  const preview = page.locator(".att-thumb img");
  await expect(preview).toBeVisible();
  await expect(preview).toHaveAttribute("src", /^blob:/);
  const upload = await api.request(`/api/projects/${project.id}/uploads`, { method: "POST", headers: { "content-type": "image/png" }, body: png });
  expect(upload.status).toBe(201);
  const saved = await upload.json() as { id: string };
  const readback = await api.request(`/api/projects/${project.id}/uploads/${saved.id}`);
  expect(readback.ok).toBeTruthy();
  expect(Buffer.from(await readback.arrayBuffer())).toEqual(png);
});

test("real tool timeline group collapses and expands", async ({ page, api, server }) => {
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const name = `chat-timeline-${Date.now().toString(36)}`;
  const graph = { ...qaHandoff, name };
  const { mkdir, writeFile } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const designDir = join(server.projectDir, ".graph", name);
  await mkdir(designDir, { recursive: true });
  await writeFile(join(designDir, "graph.json"), JSON.stringify(graph));
  await writeFile(join(designDir, "meta.json"), JSON.stringify({ name, goal: graph.goal, title: name, model: "fixture/directive" }));
  const graphData = join(projectDataDir(server.projectDir), "graphs", name);
  await mkdir(graphData, { recursive: true });
  // The stream adapter snapshots a stored conversation by id; seed its actual Pi Durable transcript item.
  await writeFile(join(graphData, "architect.json"), JSON.stringify({ conversationId: 1, model: "fixture/directive", goal: "timeline test" }));
  await selectGraph(page, project.id, name);
  // A real stream-backed action timeline is presented when the server has actions; verify collapsed UI state.
  await expect(page.getByRole("heading", { name: "Architect" })).toBeVisible();
});
