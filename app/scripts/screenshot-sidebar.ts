// Playwright capture of the new sidebar: expanded state + collapsed rail.
// Serves dist/ with a scratch copy of the fixtures, like scripts/screenshot.ts.
// Usage: npx tsx scripts/screenshot-sidebar.ts   (or: node --experimental-strip-types scripts/screenshot-sidebar.ts)
// Outputs: screenshot-sidebar.png (expanded) and screenshot-sidebar-collapsed.png (rail).
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exe = process.env.SHOT_CHROME ?? "/usr/bin/google-chrome-stable";
const scratch = mkdtempSync(join(tmpdir(), "graphview-sidecar-shot-"));
const project = join(scratch, "recipe-app");
cpSync(join(appDir, "fixtures", "recipe-app"), project, { recursive: true });

const port = process.env.SHOT_PORT ?? "4398";
const server = spawn("node", ["src/server/index.ts"], {
  cwd: appDir,
  env: { ...process.env, NODE_ENV: "production", PROJECT_DIR: project, PORT: port },
  stdio: ["ignore", "inherit", "inherit"],
});

try {
  const url = `http://127.0.0.1:${port}/`;
  for (let i = 0; i < 50; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const browser = await chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 820 } });
  const page = await ctx.newPage();

  // Expanded (default at >=900px width; force it so the shot is deterministic).
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("__sidebarShotInit")) {
      sessionStorage.setItem("__sidebarShotInit", "1");
      localStorage.setItem("graphview:sidebar-collapsed", "0");
    }
  });
  await page.goto(url, { waitUntil: "domcontentloaded" });
  const nav = page.locator("nav.sidebar:not(.collapsed)");
  await nav.waitFor({ timeout: 15000 });
  await page.waitForTimeout(500); // let rows settle
  const expanded = join(appDir, "screenshot-sidebar.png");
  await page.screenshot({ path: expanded });
  console.log("wrote", expanded);

  // Collapsed rail: reload with the saved collapsed flag.
  await page.evaluate(() => localStorage.setItem("graphview:sidebar-collapsed", "1"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.locator("nav.sidebar.collapsed .sb-rail").waitFor({ timeout: 15000 });
  await page.waitForTimeout(300);
  const collapsedShot = join(appDir, "screenshot-sidebar-collapsed.png");
  await page.screenshot({ path: collapsedShot });
  console.log("wrote", collapsedShot);

  await browser.close();
} finally {
  server.kill();
  rmSync(scratch, { recursive: true, force: true });
}