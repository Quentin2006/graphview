// Vitest setup: tests never read the developer's real ~/.config/graphview/settings.json, and every test starts
// from the default run settings except maxAttempts: 5, which keeps retry-exhaustion tests fast (the product default
// is 10). A test that needs other limits calls setRunSettings({ maxAttempts: 5, ... }) or setRunSettings(undefined).
// TMPDIR is isolated per test file and removed after it, so temp directories tests forget to delete cannot pile up.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach } from "vitest";
import { setRunSettings } from "../engine/settings.ts";
import { isolateTmpdir } from "./tmpdir.ts";

const temp = isolateTmpdir();
afterAll(temp.cleanup);
process.env.GRAPHVIEW_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), "gv-test-config-"));
beforeEach(() => setRunSettings({ maxAttempts: 5 }));
