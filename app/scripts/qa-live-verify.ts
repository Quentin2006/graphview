// Pure wait/verify logic for qa-live.ts, split out so it can be regression-tested without a live run.
import type { LiveRunState } from "../src/shared/runstate.ts";

export const QA_OUTPUT_FILE = "qa-live-output.txt";
export const QA_OUTPUT_TEXT = "qa live ok";

export type FetchLive = () => Promise<{ live?: LiveRunState | null }>;
type Sleep = (ms: number) => Promise<unknown>;

/** Poll until the run reaches a terminal outcome. `done` returns; `attention` (or a failed node under `done`) and deadline throw. */
export async function waitForRunDone(
  fetchLive: FetchLive,
  opts: { deadline: number; sleep: Sleep; pollMs?: number },
): Promise<LiveRunState> {
  const { deadline, sleep, pollMs = 1000 } = opts;
  while (Date.now() < deadline) {
    const live = (await fetchLive()).live;
    if (live) {
      const effective = live.status === "finished" ? live.previousStatus : live.status;
      if (effective === "done") {
        const bad = Object.entries(live.nodes).filter(([, n]) => n.status === "failed" || n.status === "needs-user").map(([id]) => id);
        if (bad.length) throw new Error(`run reported done but node(s) failed: ${bad.join(", ")}`);
        return live;
      }
      if (effective === "attention") {
        const bad = Object.entries(live.nodes).filter(([, n]) => n.status === "failed" || n.status === "needs-user").map(([id]) => id);
        throw new Error(`run ended in attention${bad.length ? ` (node(s): ${bad.join(", ")})` : ""}`);
      }
    }
    await sleep(pollMs);
  }
  throw new Error("run did not reach done before the QA deadline");
}

/** The harness must never write this file itself: content is whatever the finished run left on disk (null when absent). */
export function assertQaOutput(content: string | null | undefined): void {
  if (content == null) throw new Error(`run did not produce ${QA_OUTPUT_FILE}`);
  if (!content.includes(QA_OUTPUT_TEXT)) throw new Error(`run output ${QA_OUTPUT_FILE} does not contain '${QA_OUTPUT_TEXT}'`);
}
