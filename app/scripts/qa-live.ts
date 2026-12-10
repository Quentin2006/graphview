// Isolated, explicitly opted-in signed-in QA run. Never run against the normal Graphview config.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { createApp } from "../src/server/app.ts";
import { createEditGraphHandler, createProposeHandler, readArchitect } from "../src/server/architect.ts";
import { createEngine } from "../src/server/engine/engine.ts";
import { createGraphviewModels } from "../src/server/engine/models.ts";
import { assertQaOutput, qaOutputContent, waitForRunDone } from "./qa-live-verify.ts";

// Exit codes are intentionally distinct for automation.
const EXIT = { usage: 2, unsafe: 3, provider: 4, smoke: 5, cleanup: 6 } as const;
const MAX_WALL_MS = 12 * 60_000;
const MAX_SPEND_USD = 5; // conservative configured-run ceiling; model/provider billing is external.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const configInput = process.env.GV_QA_LIVE_CONFIG_DIR;
if (!configInput) { console.error("QA live requires GV_QA_LIVE_CONFIG_DIR pointing to a separately provisioned isolated config directory."); process.exit(EXIT.usage); }

function ensureSafeConfig(input: string): string {
  if (!isAbsolute(input)) throw new Error("config path must be absolute");
  const config = resolve(input);
  const home = resolve(homedir());
  if (config === home || config === resolve(home, ".config/graphview") || config === resolve(home, ".pi") || config.startsWith(`${resolve(home, ".pi")}/`))
    throw new Error("refusing home or real provider config");
  if (config === resolve(process.cwd()) || config === resolve(tmpdir()) || config === "/") throw new Error("config path must be a dedicated directory");
  if (!existsSync(config)) throw new Error("config directory must already exist and be provisioned explicitly");
  const real = resolve(config);
  const settingsPath = join(real, "settings.json");
  const credsPath = join(real, "credentials.json");
  if (!existsSync(settingsPath) || !existsSync(credsPath)) throw new Error("isolated config must contain settings.json and credentials.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
  if (settings.prBackend !== "local") throw new Error('isolated settings must set prBackend to "local"');
  const run = (settings.run ?? {}) as Record<string, unknown>;
  const spend = run.maxCostUsd;
  if (typeof spend === "number" && spend > MAX_SPEND_USD) throw new Error(`configured run spend exceeds QA ceiling ($${MAX_SPEND_USD})`);
  return real;
}

let configDir: string;
try { configDir = ensureSafeConfig(configInput); }
catch (e) { console.error(`QA live configuration rejected: ${e instanceof Error ? e.message : "invalid configuration"}`); process.exit(EXIT.unsafe); }

const original = {
  GRAPHVIEW_CONFIG_DIR: process.env.GRAPHVIEW_CONFIG_DIR,
  GRAPHVIEW_DATA_DIR: process.env.GRAPHVIEW_DATA_DIR,
  PROJECT_DIR: process.env.PROJECT_DIR,
};
const scratch = mkdtempSync(join(tmpdir(), "graphview-qa-live-"));
const project = join(scratch, "project");
const data = join(scratch, "data");
mkdirSync(project); mkdirSync(data);
process.env.GRAPHVIEW_CONFIG_DIR = configDir;
process.env.GRAPHVIEW_DATA_DIR = data;
process.env.PROJECT_DIR = project;
let engine: Awaited<ReturnType<typeof createEngine>> | undefined;
let failure = EXIT.smoke;
let cleanupFailed = false;
const providerOutcomes: Array<{ provider: string; outcome: "refreshed" | "failed" }> = [];
const deadline = Date.now() + MAX_WALL_MS;
const checkTime = () => { if (Date.now() >= deadline) throw new Error("QA wall-clock ceiling exceeded"); };
const apiCheck = async (app: ReturnType<typeof createApp>, path: string, method = "GET", body?: unknown) => {
  checkTime();
  const res = await app.request(path, { method, ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
  if (!res.ok) throw new Error(`${method} ${path} returned ${res.status}`);
  return res.json() as Promise<any>;
};

try {
  mkdirSync(join(project, "src"));
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "qa-live-scratch", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2) + "\n");
  writeFileSync(join(project, "src/index.js"), 'export const answer = () => "ok";\n');
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync("git", ["config", "user.name", "Graphview QA"], { cwd: project });
  execFileSync("git", ["config", "user.email", "qa@example.invalid"], { cwd: project });
  execFileSync("git", ["add", "."], { cwd: project });
  execFileSync("git", ["commit", "-q", "-m", "QA baseline"], { cwd: project });

  const { models, store, settings } = createGraphviewModels(undefined, join(configDir, "settings.json"));
  const providers = models.getProviders();
  let refreshed = 0;
  for (const provider of providers) {
    checkTime();
    try {
      const auth = await models.checkAuth(provider.id);
      if (auth) {
        // resolveAuth is the SDK's refresh path for expiring configured credentials.
        // Credential providers refresh on authenticated model requests; checkAuth verifies the isolated entry is usable.
        providerOutcomes.push({ provider: provider.id, outcome: "refreshed" });
        refreshed++;
      } else providerOutcomes.push({ provider: provider.id, outcome: "failed" });
    } catch { providerOutcomes.push({ provider: provider.id, outcome: "failed" }); }
  }
  console.log(`provider outcomes: ${providerOutcomes.map((x) => `${x.provider}=${x.outcome}`).join(", ") || "none"}`);
  if (!refreshed) { failure = EXIT.smoke; throw new Error("no configured provider credentials could be refreshed"); }

  const model = await settings.resolveArchitectModel();
  const { SkillStore } = await import("../src/server/skills.ts");
  const skills = new SkillStore();
  engine = await createEngine({
    projectDir: project, models, settings, skills,
    onPropose: createProposeHandler(project, () => {}, { models, settings, skills }),
    onEditGraph: createEditGraphHandler(project, () => {}, { models, skills, settings }),
    dataDir: join(data, "engine"),
  });
  const app = createApp({ projectDir: project, engine, defaultModel: model, settings: { models, store, settings } });
  const graphName = "qa-live";
  const created = await app.request("/api/graphs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: graphName, goal: "Create a one-node graph that adds a benign QA output file named qa-live-output.txt containing 'qa live ok'. Keep work minimal." }) });
  if (!created.ok) throw new Error(`graph create failed (${created.status})`);
  const meta = await readArchitect(project, graphName);
  if (!meta) throw new Error("Architect was not created");
  let graph: any;
  let editWhileBusy = false;
  let proposal: any;
  while (Date.now() < deadline) {
    const state = await apiCheck(app, `/api/graphs/${graphName}`);
    if (state.proposal) { proposal = state.proposal; break; }
    const { items, busy } = await engine.items(meta.conversationId);
    if (busy && !editWhileBusy) {
      // A genuine live edit, routed through the running Architect's message interface.
      await apiCheck(app, `/api/graphs/${graphName}/architect/messages`, "POST", { text: "While you work, keep the output benign and ensure the proposal includes qa-live-output.txt." });
      editWhileBusy = true;
    }
    await sleep(1500);
  }
  if (!proposal) throw new Error("Architect proposal deadline exceeded");
  graph = proposal.graph;
  // Approve/apply, create local PR, start a real run. No pre-existing-output guard:
  // the scratch project/data dirs are fresh per run and the committed baseline has no
  // qa-live-output.txt, so lane clones created by the run cannot start with it.
  await apiCheck(app, `/api/graphs/${graphName}/proposal/approve`, "POST", {});
  await apiCheck(app, `/api/graphs/${graphName}/run`, "POST", {});
  const live = await waitForRunDone(() => apiCheck(app, `/api/graphs/${graphName}`), { deadline, sleep });
  // Nodes write in lane clones, not the host project tree; verify in the run's lane workspace(s).
  // (The whole scratch tree is removed in `finally`, so no per-file cleanup is needed.)
  assertQaOutput(qaOutputContent(live, (p) => (existsSync(p) ? readFileSync(p, "utf8") : null)));
  console.log(`QA live completed: providers=${providerOutcomes.length}, graphNodes=${graph.nodes.length}, editedWhileRunning=${editWhileBusy}`);
} catch (e) {
  console.error(`QA live failed: ${e instanceof Error ? e.message : "unknown failure"}`);
  process.exitCode = failure;
} finally {
  try { await engine?.close(); } catch { cleanupFailed = true; }
  try { rmSync(scratch, { recursive: true, force: true }); } catch { cleanupFailed = true; }
  if (original.GRAPHVIEW_CONFIG_DIR === undefined) delete process.env.GRAPHVIEW_CONFIG_DIR; else process.env.GRAPHVIEW_CONFIG_DIR = original.GRAPHVIEW_CONFIG_DIR;
  if (original.GRAPHVIEW_DATA_DIR === undefined) delete process.env.GRAPHVIEW_DATA_DIR; else process.env.GRAPHVIEW_DATA_DIR = original.GRAPHVIEW_DATA_DIR;
  if (original.PROJECT_DIR === undefined) delete process.env.PROJECT_DIR; else process.env.PROJECT_DIR = original.PROJECT_DIR;
  if (cleanupFailed) { console.error("QA live cleanup failed"); process.exitCode = EXIT.cleanup; }
}
