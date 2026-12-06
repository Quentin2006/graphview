import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";

const tinyPng = () => Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/pXcAAAAASUVORK5CYII=",
  "base64",
);
const selectGraph = async (page: import("@playwright/test").Page, projectId: string, name: string) => {
  await page.evaluate(({ projectId, name }) => localStorage.setItem("graphview:current", JSON.stringify({ projectId, name })), { projectId, name });
  await page.reload();
};

test("Architect composer supports Markdown, Enter and Shift+Enter; generated PNG upload reads back", async ({ page, api, createGraph }) => {
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const name = await createGraph(qaHandoff, "chat-upload");
  await selectGraph(page, project.id, name);
  const composer = page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…");
  await expect(composer).toBeVisible();

  await composer.fill("**bold** and `inline-code`");
  await composer.press("End");
  await composer.press("Shift+Enter");
  await expect(composer).toHaveValue("**bold** and `inline-code`\n");
  await expect(page.getByText("bold", { exact: true })).toHaveCount(0);
  await composer.press("Enter");
  await expect(composer).toHaveValue("");
  await expect(page.locator(".msg.ai strong").filter({ hasText: "bold" })).toBeVisible();
  await expect(page.locator(".msg.ai code").filter({ hasText: "inline-code" })).toBeVisible();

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

test("real tool timeline group collapses and expands", async ({ page, api, createGraph, architectSend }) => {
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const name = await createGraph(qaHandoff, "chat-timeline");
  await selectGraph(page, project.id, name);
  await expect(page.getByRole("heading", { name: "Architect" })).toBeVisible();
  await architectSend("Propose a publish node");
  await expect(page.getByRole("heading", { name: "Proposal v2" })).toBeVisible();
  const steps = page.getByRole("button", { name: /1 tool · propose_graph/ });
  await expect(steps).toHaveAttribute("aria-expanded", "false");
  await steps.click();
  await expect(steps).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".tl-step")).toContainText("propose_graph");
  await steps.click();
  await expect(page.locator(".tl-step")).toHaveCount(0);
});
