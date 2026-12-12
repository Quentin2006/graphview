// Vitest setup: tests never read the developer's real ~/.config/graphview/settings.json, and every test starts
// from the default run settings except maxAttempts: 5, which keeps retry-exhaustion tests fast (the product default
// is 10). A test that needs other limits calls setRunSettings({ maxAttempts: 5, ... }) or setRunSettings(undefined).
import { mkdtempSync } from "./tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach } from "vitest";
import { setRunSettings } from "../engine/settings.ts";

process.env.GRAPHVIEW_CONFIG_DIR ??= mkdtempSync(join(tmpdir(), "gv-test-config-"));
beforeEach(() => setRunSettings({ maxAttempts: 5 }));
