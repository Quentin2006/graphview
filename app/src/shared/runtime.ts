/** External agent runtimes supported by Graphview. Pi remains the default. */
export const RUNTIME_IDS = ["pi", "claude-code", "codex", "opencode", "pi-cli"] as const;
export type RuntimeId = typeof RUNTIME_IDS[number];
/** The runtime ids quoted for an error message: `"pi", "claude-code", ...`. */
export const RUNTIME_ID_LIST = RUNTIME_IDS.map((id) => `"${id}"`).join(", ");
export const RUNTIME_LABELS: Record<RuntimeId, string> = {
  pi: "Pi (built in)", "claude-code": "Claude Code", codex: "Codex", opencode: "OpenCode", "pi-cli": "Pi CLI",
};
export const isRuntimeId = (value: unknown): value is RuntimeId =>
  typeof value === "string" && (RUNTIME_IDS as readonly string[]).includes(value);
