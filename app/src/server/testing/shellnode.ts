// Test helper: an agent node that runs one shell script through its bash tool and submits (the faux DIRECTIVE
// language splits on ";" and "|", so the script travels base64-encoded). Replaces the removed command nodes in tests.
import type { GraphNode } from "../../shared/types.ts";

export function shellNode(id: string, script: string, files: string[] = [], inputs: string[] = [], extra: Partial<GraphNode> = {}): GraphNode {
  const b64 = Buffer.from(script, "utf8").toString("base64");
  return {
    id, title: id, prompt: `DIRECTIVE: BASH printf %s ${b64} | base64 -d | bash; SUBMIT`,
    input: { files: inputs }, output: { files, summary: true }, ...extra,
  };
}
