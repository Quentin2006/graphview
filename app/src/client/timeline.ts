// Pure helpers that turn the flat conversation (ArchItem[]) into render blocks for the chat panel.
import type { ArchItem } from "../shared/arch.ts";
import { isFinishedStatus, type RunNodeStatus } from "./status.ts";

/** One-line note for a node's status in the panel; skipped is a neutral, finished outcome. */
export function statusNote(status: RunNodeStatus): string {
  if (status === "skipped") return "Skipped — its route was not taken.";
  if (status === "done") return "Done.";
  if (status === "failed") return "Failed.";
  if (status === "held") return "Held — waiting for the Architect.";
  if (status === "needs-user") return "This node needs your help.";
  if (status === "running") return "Running…";
  return "Waiting for inputs.";
}

/** Whether a node status counts as finished (done or skipped). */
export const isFinished = isFinishedStatus;

export type StepItem = Extract<ArchItem, { kind: "reasoning" | "tool" }>;
export type ToolStep = Extract<ArchItem, { kind: "tool" }>;

/** A run of consecutive reasoning/tool items, shown as one collapsible summary row. */
export interface StepsBlock {
  kind: "steps";
  /** The first step's id: stable while the run grows, so React keeps the group mounted. */
  id: string;
  steps: StepItem[];
  /** Some step is still running. */
  running: boolean;
  /** Unique tool names in order of first use. */
  toolNames: string[];
  /** Number of tool steps (reasoning not counted). */
  toolCount: number;
}

export type Block = Exclude<ArchItem, { kind: "reasoning" | "tool" }> | StepsBlock;

export const isStep = (it: ArchItem): it is StepItem => it.kind === "reasoning" || it.kind === "tool";

function makeSteps(steps: StepItem[]): StepsBlock {
  const names: string[] = [];
  let toolCount = 0;
  let running = false;
  for (const s of steps) {
    if (s.status === "running") running = true;
    if (s.kind === "tool") {
      toolCount++;
      if (!names.includes(s.name)) names.push(s.name);
    }
  }
  return { kind: "steps", id: steps[0]!.id, steps, running, toolNames: names, toolCount };
}

/** user/ai/sys pass through unchanged; each run of reasoning/tool items becomes one `steps` block. */
export function groupItems(items: readonly ArchItem[]): Block[] {
  const out: Block[] = [];
  let run: StepItem[] = [];
  const flush = () => {
    if (run.length) out.push(makeSteps(run));
    run = [];
  };
  for (const it of items) {
    if (isStep(it)) run.push(it);
    else { flush(); out.push(it); }
  }
  flush();
  return out;
}

/** 12400 -> "12s", 65000 -> "1m 5s", under a second -> "1s". */
export function formatDuration(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

/** "Thought for 12s", or "Thinking" when running or the duration is unknown. */
export function reasoningLabel(r: Extract<ArchItem, { kind: "reasoning" }>): string {
  if (r.status === "running" || r.durationMs === undefined) return "Thinking";
  return `Thought for ${formatDuration(r.durationMs)}`;
}

/** What the collapsed summary row says. */
export function summaryLabel(b: StepsBlock): string {
  if (b.running) {
    const cur = [...b.steps].reverse().find((s) => s.status === "running")!;
    return cur.kind === "tool" ? `Running ${cur.name}…` : "Thinking…";
  }
  if (b.toolCount === 0) {
    const r = b.steps.find((s) => s.kind === "reasoning");
    return r && r.kind === "reasoning" ? reasoningLabel(r) : "Thinking";
  }
  return `${b.toolCount} ${b.toolCount === 1 ? "tool" : "tools"} · ${b.toolNames.join(", ")}`;
}

export const hasFailed = (b: StepsBlock): boolean => b.steps.some((s) => s.kind === "tool" && s.status === "error");

/** "src/a/b.ts" -> ["src/a/", "b.ts"]. */
export function splitPath(p: string): [string, string] {
  const i = p.lastIndexOf("/");
  return i < 0 ? ["", p] : [p.slice(0, i + 1), p.slice(i + 1)];
}
