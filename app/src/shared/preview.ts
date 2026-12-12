/** A project's local dev server, reached only through Graphview's authenticated /preview/<projectId>/ proxy. */
export interface DevServerConfig {
  /** The loopback port the dev server listens on. The proxy always talks to 127.0.0.1, never another host. */
  port: number;
}

/** Lowest port accepted: 0 would let the OS choose a port the user cannot know. */
export const DEV_SERVER_PORT_MIN = 1;
export const DEV_SERVER_PORT_MAX = 65535;

/** Empty string (a valid port) or a human-readable problem. */
export function devServerPortProblem(value: unknown): string | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return "port must be an integer";
  if (value < DEV_SERVER_PORT_MIN || value > DEV_SERVER_PORT_MAX) return `port must be between ${DEV_SERVER_PORT_MIN} and ${DEV_SERVER_PORT_MAX}`;
  return "";
}
