import { test, expect } from "./support/test.ts";
import type { GraphNode } from "../src/shared/types.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { directiveModels } from "../src/server/engine/directive-model.ts";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { Message } from "@earendil-works/pi-ai";

const exec = promisify(execFile);
const toolText = (ctx: { messages: Message[] }, name: string, args: Record<string, unknown>) =>
  fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
const built = directiveModels((ctx) => {
  const latest = ctx.messages.at(-1)!;
  if (latest.role === "toolResult") return fauxAssistantMessage("Recovery action recorded.");
  const text = typeof latest.content === "string" ? latest.content : "";
  if (text.includes("background event")) return toolText(ctx, "inspect_run", {});
  return fauxAssistantMessage("I am monitoring the raised node.");
});

const agent = (id: string, directive: string, outputFiles: string[], check?: string): GraphNode => ({
  id, title: id, prompt: `DIRECTIVE: ${directive}`, isolation: "host", input: { files: [] },
  output: { files: outputFiles, summary: true, ...(check ? { check } : {}) },
});

test("a check failure wakes the Architect, holds one node, and lets independent work progress", async ({ page, api, createGraph, waitFor, scratchRoot }) => {
  const graphName = await createGraph({
    name: "qa-architect-wake", goal: "Recover a failed check while independent work progresses", version: 1,
    nodes: [
      agent("broken", "WRITE broken.md|# Broken\\nCandidate\\n", ["broken.md"], "test -f repair-marker"),
      agent("independent", "WRITE independent.md|# Independent\\nReady work\\n", ["independent.md"]),
    ], edges: [],
  }, "qa-architect-wake");
  const projectDir = `${scratchRoot}/server/project`;
  await exec("git", ["init", "-q"], { cwd: projectDir });
  await exec("git", ["config", "user.name", "Fixture"], { cwd: projectDir });
  await exec("git", ["config", "user.email", "fixture@example.test"], { cwd: projectDir });
  await exec("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "fixture base"], { cwd: projectDir });

  // This production E2E server is wired to the provider catalog; make the fixture provider available
  // to its engine before starting work.
  await api.request("/api/models", { method: "GET" });
  await page.reload();
  await page.getByText(graphName, { exact: true }).first().click();
  await page.getByRole("button", { name: "Run graph" }).click();

  const stateUrl = `/api/graphs/${encodeURIComponent(graphName)}`;
  const raised = await waitFor(async () => (await api.json<any>(stateUrl)).live,
    (run) => run?.nodes?.broken?.status === "held" && !!run.inbox?.some((item: any) => item.node === "broken" && item.kind === "raise"),
    "check failure should raise and hold broken");
  expect(raised.nodes.broken.status).toBe("held");
  expect(raised.nodes.independent.status).toBe("done");
  expect(raised.inbox).toContainEqual(expect.objectContaining({ node: "broken", kind: "raise", reason: "check-failed", to: "architect", resolved: false }));

  const finalRun = await waitFor(async () => (await api.json<any>(stateUrl)).live,
    (run) => run?.inbox?.some((item: any) => item.node === "broken" && item.kind === "raise" && item.to === "user"),
    "unresolved raise should be handed to the user when Architect turn ends");
  expect(finalRun.nodes.broken.status).toBe("held");
  expect(finalRun.nodes.independent.status).toBe("done");
  await expect(page.locator("body")).toContainText("needs you");
  await expect(page.locator("body")).toContainText("Raised: broken - check-failed");
});
