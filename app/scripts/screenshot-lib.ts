// Shared readiness and output checks for the screenshot scripts.
import { renameSync } from "node:fs";

// Waits for the server to answer. Fails when it never does, or when the child
// exits first (e.g. EADDRINUSE because something else already owns the port).
export async function waitForServer(
  url: string,
  child: { exitCode: number | null },
  attempts = 50,
  delayMs = 100,
): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    const answered = await fetch(url).then((r) => r.ok, () => false);
    if (answered) {
      // Give a failed bind a moment to surface before trusting the port.
      await new Promise((r) => setTimeout(r, delayMs));
      if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}) before answering ${url}`);
      return;
    }
    if (child.exitCode !== null) throw new Error(`server exited (${child.exitCode}) before answering ${url}`);
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error(`server did not answer ${url} after ${attempts} attempts`);
}

// Publishes Chrome's screenshot only if it actually wrote one: a failed page load
// exits 0 but leaves no file, and an old screenshot must not pass for new evidence.
export function publishScreenshot(temp: string, out: string): void {
  try {
    renameSync(temp, out);
  } catch {
    throw new Error(`chrome wrote no screenshot to ${out}`);
  }
}
