// Pure helpers that turn the flat conversation (ArchItem[]) into render blocks for the chat panel.
import type { ArchItem } from "../shared/arch.ts";
import type { ArchitectAction, LiveInboxItem } from "../shared/runstate.ts";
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

/** One run-control action of the Architect (pause, restart, graph edit, ...), shown as a compact card in place. */
export interface ActionBlock { kind: "action"; id: string; action: ArchitectAction }
/** A muted one-line marker for a raise the Architect is still handling (the hidden system turn itself is never shown). */
export interface RaisedBlock { kind: "raised"; id: string; text: string }

export type Block = Exclude<ArchItem, { kind: "reasoning" | "tool" }> | StepsBlock | ActionBlock | RaisedBlock;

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

const timeOf = (a: ArchitectAction): number => {
  const t = Date.parse(a.time);
  return Number.isFinite(t) ? t : 0;
};

/**
 * `groupItems` with the Architect's actions woven in. The control tool calls (pause_run, edit_graph, ...) are tool items
 * in the transcript, and the action log has one entry per successful call, so each action replaces the tool item it came
 * from (matched per tool name, newest first: older items may have been compacted away). An action without a tool item
 * (a hand-back at the end of a turn, an action from before a compaction) goes right after the latest matched action that
 * is not newer than it, after everything when it is newer than all matched ones, or first when none is older.
 */
export function weaveActions(items: readonly ArchItem[], actions: readonly ArchitectAction[] | undefined): Block[] {
  const acts = actions ?? [];
  if (!acts.length) return groupItems(items);
  const tools = new Set(acts.map((a) => a.tool));
  const matched = new Map<string, ArchitectAction>(); // tool item id -> action
  for (const tool of tools) {
    const its = items.filter((it): it is ToolStep => it.kind === "tool" && it.name === tool && it.status !== "error");
    const as = acts.filter((a) => a.tool === tool);
    const k = Math.min(its.length, as.length);
    for (let i = 1; i <= k; i++) matched.set(its[its.length - i]!.id, as[as.length - i]!);
  }
  const used = new Set(matched.values());
  const loose = acts.filter((a) => !used.has(a)).sort((a, b) => timeOf(a) - timeOf(b));
  const seq: Array<ArchItem | ActionBlock> = items.map((it) => {
    const a = matched.get(it.id);
    return a ? { kind: "action", id: `action-${a.id}`, action: a } : it;
  });
  const blockOf = (a: ArchitectAction): ActionBlock => ({ kind: "action", id: `action-${a.id}`, action: a });
  const anchors = seq.flatMap((b, i) => (b.kind === "action" ? [{ at: i, time: timeOf(b.action) }] : []));
  const after = new Map<number, ActionBlock[]>(); // index in seq -> blocks placed after it (-1: first)
  const tail: ActionBlock[] = [];
  for (const a of loose) {
    const t = timeOf(a);
    if (anchors.length && t > Math.max(...anchors.map((x) => x.time))) { tail.push(blockOf(a)); continue; }
    if (!anchors.length) { tail.push(blockOf(a)); continue; }
    const older = anchors.filter((x) => x.time <= t);
    const at = older.length ? older.reduce((m, x) => (x.time >= m.time ? x : m)).at : -1;
    after.set(at, [...(after.get(at) ?? []), blockOf(a)]);
  }
  const ordered: Array<ArchItem | ActionBlock> = [...(after.get(-1) ?? [])];
  seq.forEach((b, i) => { ordered.push(b, ...(after.get(i) ?? [])); });
  ordered.push(...tail);
  const out: Block[] = [];
  let pending: ArchItem[] = [];
  for (const b of ordered) {
    if (b.kind === "action") { out.push(...groupItems(pending)); pending = []; out.push(b); }
    else pending.push(b);
  }
  out.push(...groupItems(pending));
  return out;
}

/** "Raised: build - max-attempts" markers for the raises the Architect is handling right now. */
export function raisedMarkers(inbox: readonly LiveInboxItem[] | undefined): RaisedBlock[] {
  return (inbox ?? [])
    .filter((i) => !i.resolved && i.kind === "raise" && i.to === "architect")
    .map((i) => ({ kind: "raised" as const, id: `raised-${i.id}`, text: `Raised: ${i.node} - ${i.reason ?? (i.text.split(/\r?\n/)[0] ?? "").slice(0, 100)}` }));
}

/** Which icon an action card shows; unknown tools fall back to a dot. */
export type ActionIcon = "pause" | "play" | "graph" | "restart" | "message" | "release" | "bell" | "dot";
export function actionIcon(tool: string): ActionIcon {
  switch (tool) {
    case "pause_run": return "pause";
    case "resume_run": return "play";
    case "edit_graph": return "graph";
    case "restart_node": return "restart";
    case "message_node": return "message";
    case "release_node": return "release";
    case "notify_user": return "bell";
    default: return "dot";
  }
}

/** Lines of a graph-edit diff as the server logged them ("+ node ...", "- edge ...", "~ node ..."). */
export function actionDiffLines(details: string): Array<{ op: "add" | "del" | "mod" | "ctx"; text: string }> {
  return details.split(/\r?\n/).filter((l) => l.trim()).map((l) => {
    const p = l[0];
    const text = l.slice(1).trim();
    return p === "+" ? { op: "add", text } : p === "-" ? { op: "del", text } : p === "~" ? { op: "mod", text } : { op: "ctx", text: l.trim() };
  });
}

/** Time shown on an action card: local HH:MM, empty for a bad timestamp. */
export function actionTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
