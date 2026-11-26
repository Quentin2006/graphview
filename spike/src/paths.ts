import { homedir } from "node:os";
import { join } from "node:path";

/** Graphview's own config dir. Never ~/.pi. GRAPHVIEW_CONFIG_DIR overrides it (tests only). */
export const configDir = (): string => process.env.GRAPHVIEW_CONFIG_DIR ?? join(homedir(), ".config", "graphview");
export const credentialsPath = (): string => join(configDir(), "credentials.json");
/** SQLite databases live OUTSIDE the repo (the repo sits in a Syncthing folder). */
export const spikeDataDir = (): string => join(homedir(), ".local", "share", "graphview-spike");
