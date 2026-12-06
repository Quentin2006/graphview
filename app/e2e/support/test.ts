import { test as base, expect, type Browser, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Graph, GraphNode } from "../../src/shared/types.ts";
import { startIsolatedServer, type IsolatedServer } from "./server.ts";
import { VALID_SCENARIOS } from "./graphs.ts";
import type { CatalogState } from "./catalog.ts";
import { installCatalog, type CatalogFixture } from "./catalog.ts";

export { expect };
export type { IsolatedServer };
export interface ApiFixture {
  request(path: string, init?: RequestInit): Promise<Response>;
  json<T>(path: string, init?: RequestInit): Promise<T>;
}
export interface TestFixtures {
  scratchRoot: string;
  server: IsolatedServer;
  api: ApiFixture;
  createGraph(scenario: keyof typeof VALID_SCENARIOS | Graph, name?: string): Promise<string>;
  openGraph(name: string): Promise<void>;
  architectSend(text: string): Promise<void>;
  architectApply(): Promise<void>;
  waitFor<T>(read: () => Promise<T> | T, predicate: (value: T) => boolean, message?: string): Promise<T>;
  installCatalog(state?: CatalogState): Promise<CatalogFixture>;
  restartServer(): Promise<void>;
}

/** Every fixture owns a per-test scratch root, real production server, and browser context. */
export const test = base.extend<TestFixtures>({
  scratchRoot: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), "graphview-test-"));
    try { await use(root); } finally { await rm(root, { recursive: true, force: true }); }
  },
  server: async ({ scratchRoot }, use) => {
    const server = await startIsolatedServer({ root: join(scratchRoot, "server") });
    try { await use(server); } finally { await server.close(); }
  },
  page: async ({ page, server }, use) => {
    await page.goto(server.baseURL);
    await expect(page.locator("body")).not.toContainText("Internal Server Error");
    await use(page);
  },
  api: async ({ server }, use) => use({
    request: (path, init) => fetch(new URL(path, server.baseURL), init),
    async json<T>(path: string, init?: RequestInit): Promise<T> {
      const response = await fetch(new URL(path, server.baseURL), init);
      if (!response.ok) throw new Error(`${init?.method ?? "GET"} ${path} failed: ${response.status} ${await response.text()}`);
      return response.json() as Promise<T>;
    },
  }),
  createGraph: async ({ api, scratchRoot }, use) => use(async (scenario, name) => {
    const graph = typeof scenario === "string" ? VALID_SCENARIOS[scenario] : scenario;
    if (!graph) throw new Error(`Unknown graph fixture: ${String(scenario)}`);
    const chosen = name ?? `${graph.name}-${Date.now().toString(36)}`;
    const body = { ...graph, name: chosen };
    const projects = await api.json<Array<{ id: string }>>("/api/projects");
    const projectId = projects[0]?.id;
    if (!projectId) throw new Error("Fixture server has no registered project");
    // The real API intentionally only PUTs existing graph files. Seed this new deterministic fixture
    // inside the isolated project, then use the app API for subsequent reads and mutations.
    const { mkdir, writeFile } = await import("node:fs/promises");
    const graphDir = join(scratchRoot, "server", "project", ".graph", chosen);
    await mkdir(graphDir, { recursive: true });
    await writeFile(join(graphDir, "graph.json"), `${JSON.stringify(body, null, 2)}\n`);
    await writeFile(join(graphDir, "meta.json"), `${JSON.stringify({ name: chosen, goal: body.goal, title: chosen, model: "fixture/directive" }, null, 2)}\n`);
    const response = await api.request(`/api/projects/${encodeURIComponent(projectId)}/graphs/${encodeURIComponent(chosen)}`);
    if (!response.ok) throw new Error(`Create graph ${chosen} failed: ${response.status} ${await response.text()}`);
    return chosen;
  }),
  openGraph: async ({ page }, use) => use(async (name) => {
    const link = page.getByText(name, { exact: true }).first();
    await expect(link).toBeVisible(); await link.click();
  }),
  architectSend: async ({ page }, use) => use(async (text) => {
    const input = page.getByPlaceholder("Talk to the Architect: ask why, request changes, re-plan…");
    await input.fill(text);
    await page.getByRole("button", { name: "Send" }).last().click();
  }),
  architectApply: async ({ page }, use) => {
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await expect(page.getByText("Applied. Review git diff and commit it yourself.")).toBeVisible();
  },
  waitFor: async ({}, use) => use(async <T,>(read: () => Promise<T> | T, predicate: (value: T) => boolean, message = "Condition not met before timeout") => {
    let last: T;
    const deadline = Date.now() + 20_000;
    do { last = await read(); if (predicate(last)) return last; await new Promise((resolve) => setTimeout(resolve, 100)); } while (Date.now() < deadline);
    throw new Error(`${message}; last value: ${JSON.stringify(last!)}`);
  }),
  installCatalog: async ({ page }, use) => {
    const installed: CatalogFixture[] = [];
    await use(async (state) => { const fixture = await installCatalog(page, state); installed.push(fixture); return fixture; });
    for (const fixture of installed) { fixture.assertNoUnexpectedCalls(); await fixture.dispose(); }
  },
  restartServer: async ({ server, page }, use) => use(async () => {
    await server.restart();
    await page.goto(server.baseURL);
  }),
});

export { Browser, Page };
