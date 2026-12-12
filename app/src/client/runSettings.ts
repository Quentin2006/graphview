import { RUN_NUMBER_SPECS, type NumberSpec, type RunSettings } from "../shared/settings.ts";

type Key = keyof RunSettings;
export const RUN_GROUPS: ReadonlyArray<{ title: string; help: string; keys: readonly Key[] }> = [
  { title: "Scheduling & approval", help: "Control concurrency and when runs need attention.",
    keys: ["maxAttempts", "raiseAfter", "loopBudget", "parallelCap", "globalParallelCap", "globalSchedulerEnabled", "mergeNeedsApproval", "checkTimeoutSec"] },
  { title: "Auto-pilot approvals", help: "Answer approval gates automatically under strict rules. Off by default; every decision is logged in the run and destructive commands are never auto-approved.",
    keys: ["autopilotEnabled", "autopilotMilestone", "autopilotMaxPerRun", "autopilotAllowlist"] },
  { title: "Self-extending graphs", help: "Let the Architect replan the remaining graph after a step finishes, and let agent steps propose new steps. Both are off by default; 0 turns a limit off.",
    keys: ["replanOnDone", "allowNodeProposals", "maxReplansPerRun", "maxAddedNodesPerReplan", "maxAddedNodesPerRun", "maxNodeProposalsPerNode", "maxNodeProposalsPerRun"] },
  { title: "Budgets", help: "Warn or pause a run when its total token use passes a limit. 0 turns a limit off.",
    keys: ["tokenWarnAt", "tokenStopAt"] },
  { title: "Crash recovery & preview ports", help: "Set the automatic resume schedule and which container ports can be reached from the host.",
    keys: ["resumeDelaysMs", "publishedPorts"] },
];

/** Collapsed-by-default advanced groups (see RunTab's <details>). */
export const RUN_ADVANCED_GROUPS: ReadonlyArray<{ title: string; help: string; keys: readonly Key[] }> = [
  { title: "File tools", help: "Bound how much data an agent can scan or read in a tool call.",
    keys: ["readMaxBytes", "readMaxLines", "listMaxFiles", "walkMaxFiles", "searchMaxMatches", "searchMaxFileBytes", "searchMaxFiles"] },
  { title: "Inspect file counts", help: "Limit how many files the Architect sees listed.",
    keys: ["overviewMaxFiles", "detailMaxFiles"] },
  { title: "Timeline", help: "Limit the largest file diffed in transcripts.",
    keys: ["diffSourceChars"] },
  { title: "Uploads", help: "Limit screenshot attachments to Architect messages.",
    keys: ["uploadMaxBytes", "maxAttachments"] },
  { title: "Automations", help: "Limit how often automations fire each day.",
    keys: ["automationMaxRunsPerDay"] },
  { title: "Subagents", help: "Bound what a subagent spawned by a node can do.",
    keys: ["subagentTimeoutSec", "subagentMaxSteps"] },
  { title: "Warm containers", help: "Keep container lanes ready for the next node. 0 turns warming off.",
    keys: ["warmPoolSize"] },
  { title: "Steward", help: "Limit how often the repo steward scans and how long its turn may run.",
    keys: ["stewardMaxScansPerDay", "stewardTimeoutSec"] },
  { title: "Workers", help: "Remote worker machines: how often a lost worker may re-queue its lane.",
    keys: ["workerLossMaxRequeues"] },
  { title: "Browser verify", help: "Bound how long a browser verification may capture and how much evidence it keeps per node.",
    keys: ["verifyTimeoutSec", "verifyKeepPerNode"] },
];

/** Deliberately not rendered: kept in RUN_NUMBER_SPECS/server defaults, never PUT by the UI. */
export const RUN_HIDDEN_KEYS: readonly Key[] = [
  "reportMaxChars", "failureChars", "summaryChars", "detailChars", "transcriptTextChars",
  "reasoningChars", "toolOutputChars", "toolResultChars", "commandChars", "serviceSidecars",
];

/** Advanced keys whose shared label prefix (e.g. "Read tool: ") is dropped under their subhead. */
const DROP_LABEL_PREFIX = new Set<Key>([
  "readMaxBytes", "readMaxLines", "listMaxFiles", "walkMaxFiles", "searchMaxMatches", "searchMaxFileBytes", "searchMaxFiles",
  "overviewMaxFiles", "detailMaxFiles", "diffSourceChars", "automationMaxRunsPerDay", "stewardMaxScansPerDay", "stewardTimeoutSec", "workerLossMaxRequeues",
  "verifyTimeoutSec", "verifyKeepPerNode",
]);

export function runFieldInfo(key: Key): { label: string; help: string } {
  if (key === "mergeNeedsApproval") return { label: "Require approval to merge", help: "Merging into the base branch waits for your approval in the inbox." };
  if (key === "replanOnDone") return { label: "Replan after each completed step", help: "The Architect may adjust the not-yet-started part of the graph after a step finishes. Off by default." };
  if (key === "allowNodeProposals") return { label: "Let agent steps propose new steps", help: "A running agent can propose extra steps; the Architect decides whether to adopt them. Off by default." };
  if (key === "globalSchedulerEnabled") return { label: "Enable server-wide scheduling", help: "Apply the global node cap across every graph and project. Off by default." };
  if (key === "resumeDelaysMs") return { label: "Resume delays after crash / rate limit", help: "Comma-separated milliseconds. Each entry is one resume after a crash or rate limit." };
  if (key === "publishedPorts") return { label: "Preview ports published from containers", help: "Comma-separated, distinct ports. Leave empty to publish none." };
  if (key === "autopilotEnabled") return { label: "Auto-pilot: answer approvals automatically", help: "Off by default. When on, gates matching the rules below are approved without waiting for you; every decision is logged in the run." };
  if (key === "autopilotMilestone") return { label: "Auto-pilot: approve milestone merges", help: "Approve a milestone merge once its check passed and the reviewer approved. Local merges can be undone from the run panel while the base tip is unchanged." };
  if (key === "autopilotAllowlist") return { label: "Auto-pilot: command allowlist", help: "Comma-separated whole commands. A held command is auto-approved only when its whole argv exactly matches an entry (quotes and whitespace normalised; sh -c, bash -lc and eval bodies are unwrapped). Force-pushes, pushes to main and recursive deletes of / are never auto-approved." };
  if (key === "serviceSidecars") return { label: "Service sidecars", help: "Run Postgres/Redis sidecars for graphs that declare services." };
  const spec: NumberSpec = RUN_NUMBER_SPECS[key];
  const range = `${spec.min.toLocaleString()}–${spec.max.toLocaleString()}${spec.unit ? ` ${spec.unit}` : ""}.`;
  if (key === "maxAttempts") return { label: spec.label, help: `Retry a failed step up to this many times. ${range}` };
  if (key === "raiseAfter") return { label: "Escalate after N failures", help: `Counts check failures. ${range}` };
  if (key === "loopBudget") return { label: "Stop a loop after N passes", help: `Raises when a loop's pass count reaches or exceeds this budget. Loops are not affected by the failure limit above. ${range}` };
  if (key === "parallelCap") return { label: spec.label, help: `Steps running in parallel. This is the per-graph cap. ${range}` };
  if (key === "globalParallelCap") return { label: "All graphs at once", help: `Steps running in parallel across every graph and project. ${range}` };
  if (key === "subagentTimeoutSec") return { label: "Subagent step timeout", help: `A subagent step stops after this long. ${range}` };
  if (key === "subagentMaxSteps") return { label: "Subagent max steps", help: `A subagent run stops after this many steps. ${range}` };
  if (key === "warmPoolSize") return { label: "Warm container lanes", help: `Lanes kept ready for the next node. 0 turns warming off. ${range}` };
  if (key === "checkTimeoutSec") return { label: "Check commands time out after (seconds)", help: `For agent, join and milestone output.check commands. ${range}` };
  if (key === "tokenWarnAt") return { label: "Warn at (tokens, 0 = off)", help: `0 = off. Totals cover node conversations (not the Architect); the stop limit takes effect at settle boundaries — in-flight generation is not interrupted. ${range}` };
  if (key === "tokenStopAt") return { label: "Stop run at (tokens, 0 = off)", help: `0 = off. Totals cover node conversations (not the Architect); the stop limit takes effect at settle boundaries — in-flight generation is not interrupted. ${range}` };
  const dropped = DROP_LABEL_PREFIX.has(key) ? spec.label.replace(/^[^:]+:\s*/, "") : spec.label;
  return { label: dropped.charAt(0).toUpperCase() + dropped.slice(1), help: range };
}

/** Apply a PUT response without reverting fields saved by a request that overlapped it. */
export function mergeSavedRunSetting(prev: RunSettings, key: Key, saved: RunSettings): RunSettings {
  return { ...prev, [key]: saved[key] };
}

/** "10s, 30s, 1m, 2m, 5m" for the default resume delays (display only; storage stays ms csv). */
export function humanizeResumeDelays(ms: readonly number[]): string {
  return ms.map((n) => n === 0 ? "0s" : n % 60_000 === 0 ? `${n / 60_000}m` : n % 1_000 === 0 ? `${n / 1_000}s` : `${n}ms`).join(", ");
}

/** "8 MB" for the default upload cap (display only; storage stays bytes). */
export function humanizeBytes(bytes: number): string {
  if (bytes >= 1_048_576 && bytes % 1_048_576 === 0) return `${bytes / 1_048_576} MB`;
  if (bytes >= 1_024 && bytes % 1_024 === 0) return `${bytes / 1_024} KB`;
  return `${bytes} bytes`;
}

/** Malformed or empty tokens must not be interpreted as zero. */
export function parseRunInput(key: Key, raw: string): number | number[] | string[] {
  const integer = (token: string) => /^\d+$/.test(token.trim()) ? Number(token) : NaN;
  if (key === "publishedPorts" || key === "resumeDelaysMs") return raw.trim() ? raw.split(",").map(integer) : [];
  if (key === "autopilotAllowlist") return raw.split(",").map((s) => s.trim()).filter(Boolean);
  return integer(raw);
}
