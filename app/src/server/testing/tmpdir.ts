// Tests create mkdtemp directories and rarely remove them. Pointing TMPDIR at a per-file root and deleting
// that root afterwards contains every leak, whatever prefix a test chooses.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface IsolatedTmpdir {
  root: string;
  cleanup: () => void;
}

export function isolateTmpdir(): IsolatedTmpdir {
  const previous = process.env.TMPDIR;
  const root = mkdtempSync(join(tmpdir(), "gv-vitest-"));
  process.env.TMPDIR = root;
  return {
    root,
    cleanup() {
      if (previous === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = previous;
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      if (existsSync(root)) throw new Error(`test temp dirs were left behind in ${root}`);
    },
  };
}
