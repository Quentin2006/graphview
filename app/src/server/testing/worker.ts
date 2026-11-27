// Test-only: spawn a server worker and wait for its LISTENING line. On timeout the child is killed
// and the timer cleared, so a failed startup cannot leak a process or keep vitest alive.
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

const appDir = fileURLToPath(new URL("../../../", import.meta.url));

export async function startWorker(script: string, env: Record<string, string>): Promise<{ proc: ChildProcess; port: number }> {
  const proc = spawn(process.execPath, [`src/server/testing/${script}`], {
    cwd: appDir, env: { ...process.env, ...env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"],
  });
  return await new Promise((resolve, reject) => {
    let out = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      proc.kill("SIGKILL");
      reject(new Error(`worker ${script} did not start: ${out}`));
    }, 20_000);
    const finish = (fn: () => void) => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
    const onData = (d: Buffer) => {
      out += d.toString();
      const m = /LISTENING (\d+)/.exec(out);
      if (m) finish(() => resolve({ proc, port: Number(m[1]) }));
    };
    proc.stdout!.on("data", onData);
    proc.stderr!.on("data", onData);
    proc.on("exit", (code) => finish(() => reject(new Error(`worker ${script} exited ${code}: ${out}`))));
  });
}

export async function stopWorker(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const exited = new Promise<void>((r) => proc.once("exit", () => r()));
  proc.kill("SIGKILL");
  await exited;
}
