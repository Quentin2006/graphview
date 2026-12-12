// Vitest setup: tests never read the developer's real ~/.config/graphview/settings.json, and every test starts
// from the default run settings except maxAttempts: 5, which keeps retry-exhaustion tests fast (the product default
// is 10). A test that needs other limits calls setRunSettings({ maxAttempts: 5, ... }) or setRunSettings(undefined).
// Also deletes this worker's temp root after each file (see ./tmp.ts).
import { existsSync } from "node:fs";
import { afterAll, beforeEach } from "vitest";
import { setRunSettings } from "../engine/settings.ts";
import { cleanupTestTmp, tmpDir } from "./tmp.ts";

if (!process.env.GRAPHVIEW_CONFIG_DIR || !existsSync(process.env.GRAPHVIEW_CONFIG_DIR)) {
  process.env.GRAPHVIEW_CONFIG_DIR = tmpDir("gv-test-config-");
}
beforeEach(() => setRunSettings({ maxAttempts: 5 }));
afterAll(() => cleanupTestTmp());
