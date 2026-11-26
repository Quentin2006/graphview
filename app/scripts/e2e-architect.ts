// One real end-to-end Architect run. Run with: node scripts/e2e-architect.ts
// Creates a throwaway git repo with a tiny Node project, starts the real engine with Graphview's own credentials,
// asks for a graph, answers one clarifying question with "use your best judgment", and reports the proposal.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app.ts";
import { createProposeHandler, readArchitect } from "../src/server/architect.ts";
import { createEngine } from "../src/server/engine/engine.ts";
import { createGraphviewModels } from "../src/server/engine/models.ts";
import { loadDefaultModel } from "../src/server/engine/settings.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const project = mkdtempSync(join(tmpdir(), "graphview-e2e-"));
mkdirSync(join(project, "src"));
mkdirSync(join(project, "test"));
writeFileSync(join(project, "package.json"), JSON.stringify({
  name: "tiny-service", version: "1.0.0", type: "module", scripts: { test: "node --test" },
}, null, 2) + "\n");
writeFileSync(join(project, "src/server.js"),
  `import { createServer } from "node:http";\n\nexport function handler(req, res) {\n  res.setHeader("content-type", "application/json");\n  res.end(JSON.stringify({ ok: true, path: req.url }));\n}\n\nexport function start(port = 0) {\n  return createServer(handler).listen(port);\n}\n`);
writeFileSync(join(project, "test/server.test.js"),
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { handler } from "../src/server.js";\nimport { createServer } from "node:http";\n\ntest("responds with ok", async () => {\n  const server = createServer(handler).listen(0);\n  const port = server.address().port;\n  const res = await fetch(\`http://127.0.0.1:\${port}/anything\`);\n  assert.equal(res.status, 200);\n  assert.equal((await res.json()).ok, true);\n  server.close();\n});\n`);
execFileSync("git", ["init", "-q"], { cwd: project });
execFileSync("git", ["config", "user.name", "Graphview E2E"], { cwd: project });
execFileSync("git", ["config", "user.email", "e2e@example.invalid"], { cwd: project });
execFileSync("git", ["add", "."], { cwd: project });
execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: project });

const { models } = createGraphviewModels();
const defaultModel = await loadDefaultModel(models);
process.env.GRAPHVIEW_DATA_DIR ??= mkdtempSync(join(tmpdir(), "graphview-e2e-data-"));
const engine = await createEngine({ projectDir: project, models, onPropose: createProposeHandler(project, (m) => console.log(`[propose] ${m}`)) });
const app = createApp({ projectDir: project, engine, defaultModel });

const get = async () => (await (await app.request("/api/graphs/health")).json()) as any;
const goal = "Add a /health endpoint with a test";
console.log(`model: ${defaultModel.provider}/${defaultModel.modelId}`);
console.log(`project: ${project}`);
const created = await app.request("/api/graphs", {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "health", goal }),
});
if (created.status !== 201) throw new Error(`create failed: ${created.status} ${await created.text()}`);

const meta = (await readArchitect(project, "health"))!;
let asked = false;
let proposal: any = null;
const deadline = Date.now() + 6 * 60_000;
while (Date.now() < deadline) {
  const g = await get();
  if (g.proposal) { proposal = g.proposal; break; }
  const { items, busy } = await engine.items(meta.conversationId);
  const hasAnswer = items.some((i) => i.kind === "ai" || i.kind === "tool");
  if (!busy && hasAnswer && !asked) {
    asked = true;
    console.log("Architect went idle without a proposal; answering: use your best judgment");
    await engine.sendMessage(meta.conversationId, "use your best judgment");
  }
  await sleep(2000);
}
if (!proposal) {
  const { items } = await engine.items(meta.conversationId);
  console.error("NO PROPOSAL. Transcript:");
  for (const i of items) console.error(`  [${i.kind}] ${"text" in i ? i.text : `${i.name} ${i.summary} (${i.status})`}`);
  await engine.close();
  process.exit(1);
}

const { items } = await engine.items(meta.conversationId);
const attempts = items.filter((i) => i.kind === "tool" && i.name === "propose_graph") as any[];
console.log(`\nproposal v${proposal.graph.version}: ${proposal.graph.nodes.length} nodes, ${proposal.graph.edges.length} edges`);
for (const n of proposal.graph.nodes) console.log(`  - ${n.id}: ${n.title} [out ${n.output.files.join(", ")}]${n.output.check ? ` check: ${n.output.check}` : ""}`);
console.log(`propose_graph attempts: ${attempts.length} (${attempts.map((a) => a.status).join(", ")})`);
for (const a of attempts) if (a.status === "error") console.log(`  error: ${String(a.result).slice(0, 400)}`);
console.log(`graph.json written: ${existsSync(join(project, ".graph/health/graph.json"))}`);
console.log(`@@ E2E ${JSON.stringify({ project, dataDir: engine.dataDir, model: `${defaultModel.provider}/${defaultModel.modelId}`, nodes: proposal.graph.nodes.map((n: any) => n.id), attempts: attempts.length })}`);

await engine.close();
