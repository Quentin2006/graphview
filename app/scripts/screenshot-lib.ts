// Shared readiness and output checks for the screenshot scripts.
import { closeSync, copyFileSync, existsSync, fsyncSync, openSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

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
  if (!existsSync(temp)) throw new Error(`chrome wrote no screenshot to ${out}`);
  try {
    renameSync(temp, out);
  } catch (err) {
    // The scratch dir can be on another filesystem (tmpfs /tmp vs the repo), and
    // rename cannot cross filesystems. Stage a copy next to the destination so
    // the final rename stays on one filesystem, fsync it, then move it over.
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
    const staged = join(dirname(out), `.${basename(out)}.${process.pid}.tmp`);
    try {
      copyFileSync(temp, staged);
      const fd = openSync(staged, "r+");
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(staged, out);
    } finally {
      rmSync(staged, { force: true });
    }
  }
}
