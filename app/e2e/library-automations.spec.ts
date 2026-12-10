import { test, expect, type ApiFixture } from "./support/test.ts";
import type { GraphNode } from "../src/shared/types.ts";

// Built-in library entries are disabled under NODE_ENV=test (see server/library.ts
// defaultBuiltinLibraryDir), so these specs seed project entries through the library API and
// then drive the real dialogs. Covers the flows Q-59 found untested: LibraryDialog
// (list/insert/save-as-template/bundle-import/use-template) and the Automations tab
// (create/toggle/run-now/delete), previously only asserted visible in settings.spec.ts.

const agentNode = (id: string, output: string[], input: string[] = []): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: input }, output: { files: output, summary: true },
});
const seedGraph = {
  name: "placeholder", goal: "Seed goal", version: 1,
  nodes: [agentNode("a", ["a.md"]), agentNode("b", ["b.md"], ["a.md"])],
  edges: [{ from: "a", to: "b", label: "a.md" }],
};
const seedTemplate = {
  kind: "template", name: "qa-seed-template", title: "QA Seed Template",
  description: "Seeded template for e2e", version: 1, graph: seedGraph,
};
const seedPart = {
  kind: "part", name: "qa-extra-part", title: "QA Extra Part",
  description: "Seeded part for e2e", version: 1,
  nodes: [agentNode("a", ["extra.md"])], edges: [], entries: ["a"], exits: [{ node: "a" }],
};

const init = (method: string, body?: unknown): RequestInit =>
  ({ method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });

async function projectIdOf(api: ApiFixture): Promise<string> {
  return (await api.json<Array<{ id: string }>>("/api/projects"))[0]!.id;
}

async function seedLibrary(api: ApiFixture, projectId: string): Promise<void> {
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  await api.json(`${base}/library/template/${seedTemplate.name}`, init("PUT", seedTemplate));
  await api.json(`${base}/library/part/${seedPart.name}`, init("PUT", seedPart));
}

async function selectGraph(page: import("@playwright/test").Page, projectId: string, name: string): Promise<void> {
  await page.evaluate(({ id, graph }) => {
    localStorage.setItem("graphview:current", JSON.stringify({ projectId: id, name: graph }));
    localStorage.setItem("graphview:expanded", JSON.stringify({ [id]: true }));
  }, { id: projectId, graph: name });
  await page.reload();
}

const openLibrary = async (page: import("@playwright/test").Page) => {
  await page.getByRole("button", { name: "Library" }).first().click();
  return page.getByRole("dialog", { name: "Library" });
};

test("Library dialog lists entries, saves as template, inserts a part, imports a bundle, and uses a template", async ({ page, api, createGraph }) => {
  const name = await createGraph("qa-handoff", "library-e2e-graph");
  const projectId = await projectIdOf(api);
  const base = `/api/projects/${encodeURIComponent(projectId)}`;
  await seedLibrary(api, projectId);
  await selectGraph(page, projectId, name);

  const dialog = await openLibrary(page);
  const templateCard = dialog.locator(".set-card").filter({ hasText: "QA Seed Template" });
  await expect(templateCard).toBeVisible();
  await expect(templateCard.getByText("project", { exact: true })).toBeVisible();
  const partCard = dialog.locator(".set-card").filter({ hasText: "QA Extra Part" });
  await expect(partCard).toBeVisible();
  const insertButton = partCard.getByRole("button", { name: "Insert into this graph" });
  await expect(insertButton).toBeEnabled();

  // Save the open graph as a project template through the dialog form.
  await dialog.getByRole("button", { name: "Save current graph as template…" }).click();
  await dialog.getByLabel("Template name").fill("qa-saved-template");
  await dialog.getByLabel("Template description").fill("Saved from the Library dialog e2e");
  await dialog.getByRole("button", { name: "Save template", exact: true }).click();
  await expect(dialog.locator(".set-note").filter({ hasText: "as a template." })).toBeVisible();
  await expect.poll(async () =>
    (await api.json<{ items: Array<{ name: string }> }>(`${base}/library?kind=template`)).items.map((t) => t.name))
    .toContain("qa-saved-template");

  // Insert the seeded part: the dialog closes and the node lands in the graph (ids are prefixed).
  await insertButton.click();
  await expect(dialog).toBeHidden();
  await expect.poll(async () =>
    (await api.json<{ graph: { nodes: Array<{ id: string }> } }>(`/api/graphs/${name}`)).graph.nodes.map((n) => n.id))
    .toContain(`${seedPart.name}-a`);

  // Import a graph bundle file; the imported graph opens.
  const reopened = await openLibrary(page);
  const bundle = { ...seedGraph, name: "imported-bundle" };
  await reopened.locator('input[aria-label="Import graph bundle file"]').setInputFiles({
    name: "imported-bundle.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(bundle)),
  });
  await expect.poll(async () =>
    (await api.json<Array<{ name: string }>>("/api/graphs")).map((g) => g.name))
    .toContain("imported-bundle");
  await expect(reopened).toBeHidden();

  // "Use template" closes the dialog into a new-graph draft with that template preselected.
  const again = await openLibrary(page);
  await again.locator(".set-card").filter({ hasText: "QA Seed Template" })
    .getByRole("button", { name: "Start new graph from this template" }).click();
  await expect(again).toBeHidden();
  await expect(page.getByRole("heading", { name: "New graph" })).toBeVisible();
  await expect(page.getByRole("radiogroup", { name: "Template" }).getByText("QA Seed Template")).toBeVisible();
});

test("Automations tab creates from a template, toggles, runs now, and deletes", async ({ page, api, createGraph }) => {
  await createGraph("qa-handoff", "automation-target");
  const projectId = await projectIdOf(api);
  await seedLibrary(api, projectId);
  const automationsPath = `/api/projects/${encodeURIComponent(projectId)}/automations`;
  const list = () => api.json<Array<{ name: string; enabled: boolean; target: { kind: string; name: string }; lastOutcome?: { kind: string; graphName?: string } }>>(automationsPath);

  await page.getByRole("button", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.getByRole("tab", { name: "Automations", exact: true }).click();
  await expect(dialog.getByText("No automations in this project yet.")).toBeVisible();

  await dialog.getByLabel("Automation name").fill("QA nightly");
  await dialog.getByLabel("Target kind").selectOption("template");
  const target = dialog.getByLabel("Template name");
  await expect.poll(async () => target.evaluate((el) => el.tagName)).toBe("SELECT");
  await target.selectOption(seedTemplate.name);
  await dialog.getByRole("button", { name: "Create automation" }).click();

  const card = dialog.locator(".set-card").filter({ hasText: "QA nightly" });
  await expect(card.getByText(`Template: ${seedTemplate.name}`)).toBeVisible();
  await expect.poll(async () => (await list())[0]).toMatchObject({ name: "QA nightly", enabled: true, target: { kind: "template", name: seedTemplate.name } });

  // Toggle enabled off/on through the card checkbox; both land on the server.
  // click() not uncheck()/check(): the controlled checkbox resets to the server value until
  // the PUT returns, which Playwright's state assertion races.
  const toggle = card.getByLabel("Enable QA nightly");
  await toggle.click();
  await expect.poll(async () => (await list())[0]?.enabled).toBe(false);
  await expect(card.getByText("disabled", { exact: true })).toBeVisible();
  await toggle.click();
  await expect.poll(async () => (await list())[0]?.enabled).toBe(true);

  // Run now fires a template instance and records a started outcome on the card.
  await card.getByRole("button", { name: "Run now" }).click();
  await expect(card.getByText(/Last run: started/)).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => (await list())[0]?.lastOutcome).toMatchObject({ kind: "started" });
  expect((await list())[0]?.lastOutcome?.graphName).toBeTruthy();

  // Delete goes through the inline confirm and removes the record everywhere.
  await card.getByRole("button", { name: "Delete" }).click();
  await expect(card.getByText("Delete this automation?")).toBeVisible();
  await card.getByRole("button", { name: "Delete" }).click();
  await expect(card).toBeHidden();
  await expect.poll(async () => (await list()).length).toBe(0);
});
