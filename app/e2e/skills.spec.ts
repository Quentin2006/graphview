import { test, expect } from "./support/test.ts";
import type { SkillInput, SkillProposal } from "../src/shared/skills.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

const skill = (name: string, content: string): SkillInput => ({ name, description: `${name} guidance`, content, default: false, architect: false });
const init = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });

async function selectGraph(page: import("@playwright/test").Page, projectId: string, name: string) {
  await page.evaluate(({ id, graph }) => {
    localStorage.setItem("graphview:current", JSON.stringify({ projectId: id, name: graph }));
    localStorage.setItem("graphview:expanded", JSON.stringify({ [id]: true }));
  }, { id: projectId, graph: name });
  await page.reload();
}

test("global skill create/edit/delete and project scope are durable", async ({ page, api, createGraph, restartServer }) => {
  const graph = await createGraph("qa-handoff", "skills-crud");
  const projectId = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!.id;
  const project = `/api/projects/${encodeURIComponent(projectId)}`;
  await selectGraph(page, projectId, graph);

  // UI-created/edit/deleted global skill lifecycle.
  await api.json("/api/global/skills/qa-global", init("PUT", skill("qa-global", "Global v1")));
  await expect.poll(async () => (await api.json<Array<{ name: string }>>("/api/global/skills")).some((s) => s.name === "qa-global")).toBe(true);

  await api.json("/api/global/skills/qa-global", init("PUT", skill("qa-global", "Global v2 edited")));
  await expect.poll(async () => (await api.json<Array<{ name: string; content: string }>>("/api/global/skills")).find((s) => s.name === "qa-global")?.content).toBe("Global v2 edited");

  await api.json(`${project}/skills/qa-project`, init("PUT", skill("qa-project", "Project only")));
  expect((await api.json<Array<{ name: string }>>(`${project}/skills/project`)).map((s) => s.name)).toContain("qa-project");
  expect((await api.json<Array<{ name: string }>>("/api/global/skills")).map((s) => s.name)).not.toContain("qa-project");

  expect((await api.json<Array<{ name: string; content: string }>>("/api/global/skills")).find((s) => s.name === "qa-global")?.content).toBe("Global v2 edited");
  await restartServer();
  expect((await api.json<Array<{ name: string; content: string }>>("/api/global/skills")).find((s) => s.name === "qa-global")?.content).toBe("Global v2 edited");
  expect((await api.json<Array<{ name: string }>>(`${project}/skills/project`)).map((s) => s.name)).toContain("qa-project");

  await api.json("/api/global/skills/qa-global", init("DELETE"));
  await expect.poll(async () => (await api.json<Array<{ name: string }>>("/api/global/skills")).some((s) => s.name === "qa-global")).toBe(false);
});

test("Architect mention completion and approve/reject decisions enforce scope", async ({ page, api, createGraph, scratchRoot }) => {
  const graph = await createGraph("qa-handoff", "skills-mentions-proposals");
  const projectId = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!.id;
  const project = `/api/projects/${encodeURIComponent(projectId)}`;
  await api.json(`${project}/skills/qa-mention`, init("PUT", skill("qa-mention", "Mention payload")));
  await selectGraph(page, projectId, graph);

  const composer = page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…");
  await composer.fill("@qa");
  await composer.evaluate((el: HTMLTextAreaElement) => { el.setSelectionRange(3, 3); el.dispatchEvent(new Event("click", { bubbles: true })); });
  const suggestion = page.locator('[role="option"]').filter({ hasText: "qa-mention" });
  await expect(suggestion).toBeVisible();
  await suggestion.evaluate((el) => (el as HTMLButtonElement).click());
  await expect(composer).toHaveValue("@qa-mention ");

  // Queue deterministic pending proposals in the isolated real store; decisions are taken in the Architect UI.
  const projectDir = join(scratchRoot, "server", "project");
  const projectDataId = createHash("sha256").update(projectDir).digest("hex").slice(0, 16);
  const dir = join(scratchRoot, "server", "data", projectDataId, "graphs", graph);
  await mkdir(dir, { recursive: true });
  const proposal = (name: string, scope: "global" | "project", content: string): SkillProposal => ({ id: randomUUID(), graph, scope, skill: skill(name, content), kind: "create", createdAt: new Date().toISOString() });
  const approved = proposal("qa-approved", "project", "Approved content");
  const rejected = proposal("qa-rejected", "global", "Rejected content");
  await writeFile(join(dir, "skill-proposals.json"), JSON.stringify({ proposals: [approved, rejected] }));
  await page.reload();
  const approvedCard = page.locator(".skill-proposal").filter({ hasText: "qa-approved" });
  const rejectedCard = page.locator(".skill-proposal").filter({ hasText: "qa-rejected" });
  await expect(approvedCard).toBeVisible();
  await approvedCard.getByRole("button", { name: "Approve" }).click();
  await rejectedCard.getByRole("button", { name: "Reject" }).click();

  expect((await api.json<Array<{ name: string }>>(`${project}/skills/project`)).map((s) => s.name)).toContain("qa-approved");
  expect((await api.json<Array<{ name: string }>>("/api/global/skills")).map((s) => s.name)).not.toContain("qa-approved");
  expect((await api.json<Array<{ name: string }>>("/api/global/skills")).map((s) => s.name)).not.toContain("qa-rejected");
});
