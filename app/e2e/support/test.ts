import { test as base, expect, type Browser, type Page } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Graph } from "../../src/shared/types.ts";
import { startIsolatedServer, type IsolatedServer } from "./server.ts";
import { VALID_SCENARIOS } from "./graphs.ts";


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
  waitFor<T>(read: () => Promise<T> | T, predicate: (value: NoInfer<T>) => boolean, message?: string): Promise<T>;
  restartServer(): Promise<void>;
}

/** Every fixture owns a per-test scratch root, real application server, and browser context. */
export const test = base.extend<TestFixtures>({
  scratchRoot: async ({}, use) => {
    const root = await mkdtemp(join(tmpdir(), "graphview-test-"));
    try { await use(root); } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
        .catch((err) => console.warn(`[e2e] scratch cleanup incomplete for ${root}:`, (err as Error).message));
    }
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
  createGraph: async ({ api, server }, use) => use(async (scenario, name) => {
    const graph = typeof scenario === "string" ? VALID_SCENARIOS[scenario] : scenario;
    if (!graph) throw new Error(`Unknown graph fixture: ${String(scenario)}`);
    const chosen = name ?? `${graph.name}-${Date.now().toString(36)}`;
    const body = { ...graph, name: chosen, nodes: graph.nodes.map((node) => ({
      ...node, prompt: node.prompt.includes("; SUBMIT")
        ? node.prompt.slice(0, node.prompt.indexOf("; SUBMIT")).replaceAll("\n", "\\n") + node.prompt.slice(node.prompt.indexOf("; SUBMIT"))
        : node.prompt,
    })) };
    const json = { "content-type": "application/json" };
    await api.json("/api/graphs", { method: "POST", headers: json, body: JSON.stringify({ name: chosen, goal: graph.goal }) });
    // The POST creates a real Architect and metadata. Import this fixture as a known graph on disk;
    // PUT only accepts an existing graph and deliberately refuses legacy imports.
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(server.projectDir, ".graph", chosen, "graph.json"), JSON.stringify(body));
    await writeFile(join(server.projectDir, ".graph", chosen, "meta.json"), JSON.stringify({ title: chosen }));
    await api.json(`/api/graphs/${chosen}`);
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
    await expect(page.getByText("Proposal applied — review git diff and commit it yourself.")).toBeVisible();
  },
  waitFor: async ({}, use) => use(async <T,>(read: () => Promise<T> | T, predicate: (value: NoInfer<T>) => boolean, message = "Condition not met before timeout") => {
    let last: T;
    const deadline = Date.now() + 20_000;
    do { last = await read(); if (predicate(last)) return last; await new Promise((resolve) => setTimeout(resolve, 100)); } while (Date.now() < deadline);
    throw new Error(`${message}; last value: ${JSON.stringify(last!)}`);
  }),
  restartServer: async ({ server, page }, use) => use(async () => {
    await server.restart();
    await page.goto(server.baseURL);
  }),
});

export type { Browser, Page };
