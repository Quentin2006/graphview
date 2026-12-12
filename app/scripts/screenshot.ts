// Headless screenshot of a production build: serves dist/ + a scratch copy of the fixtures.
// `--mobile` renders at iPhone 15 Pro size (390x844) and writes screenshot-mobile.png.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { publishScreenshot, waitForServer } from "./screenshot-lib.ts";

const appDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const mobile = process.argv.includes("--mobile");
const scratch = mkdtempSync(join(tmpdir(), "graphview-shot-"));
const project = join(scratch, "recipe-app");
cpSync(join(appDir, "fixtures", "recipe-app"), project, { recursive: true });

const port = process.env.SHOT_PORT ?? "4399";
const server = spawn("node", ["src/server/index.ts"], {
  cwd: appDir,
  env: { ...process.env, NODE_ENV: "production", PROJECT_DIR: project, PORT: port },
  stdio: ["ignore", "inherit", "inherit"],
});

try {
  const url = `http://127.0.0.1:${port}/`;
  await waitForServer(url, server);
  const out = join(appDir, mobile ? "screenshot-mobile.png" : "screenshot.png");
  const temp = join(scratch, "shot.png");
  const size = mobile ? "--window-size=390,844" : "--window-size=1600,820";
  const r = spawnSync("google-chrome-stable", [
    "--headless", "--no-sandbox", "--disable-gpu", "--hide-scrollbars",
    "--user-data-dir=" + join(scratch, "chrome"),
    size, "--virtual-time-budget=6000", `--screenshot=${temp}`, url,
  ], { stdio: "inherit" });
  if (r.status !== 0) throw new Error("chrome exited " + r.status);
  publishScreenshot(temp, out);
  console.log("wrote", out);
} finally {
  server.kill();
  rmSync(scratch, { recursive: true, force: true });
}
