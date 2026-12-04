// Runs searchFiles off the main thread so a catastrophic regex is killed by searchTool's timeout.
import { parentPort } from "node:worker_threads";
import { ConfineError, searchFiles, type SearchLimits } from "./confined.ts";

const port = parentPort!;
port.on("message", (req: { projectDir: string; pattern: string; opts: { regex?: boolean; glob?: string; ignoreCase?: boolean }; limits: SearchLimits }) => {
  searchFiles(req.projectDir, req.pattern, req.opts, req.limits)
    .then((out) => port.postMessage({ ok: true, out }))
    .catch((e: unknown) =>
      port.postMessage({ ok: false, error: String((e as Error)?.message ?? e), confine: e instanceof ConfineError }));
});
