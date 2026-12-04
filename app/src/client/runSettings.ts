import { RUN_NUMBER_SPECS, type NumberSpec, type RunSettings } from "../shared/settings.ts";

type Key = keyof RunSettings;
export const RUN_GROUPS: ReadonlyArray<{ title: string; help: string; keys: readonly Key[] }> = [
  { title: "Scheduling & approval", help: "Control concurrency and when runs need attention.",
    keys: ["maxAttempts", "raiseAfter", "parallelCap", "mergeNeedsApproval"] },
  { title: "Recovery & networking", help: "Set the automatic resume schedule and which container ports can be reached from the host.",
    keys: ["resumeDelaysMs", "publishedPorts"] },
  { title: "File tools", help: "Bound how much data an agent can scan or read in a tool call.",
    keys: ["readMaxBytes", "readMaxLines", "listMaxFiles", "walkMaxFiles", "searchMaxMatches", "searchMaxFileBytes", "searchMaxFiles"] },
  { title: "Inspect limits", help: "Limit the detail the Architect sees when it inspects a run.",
    keys: ["reportMaxChars", "failureChars", "summaryChars", "detailChars", "transcriptTextChars", "overviewMaxFiles", "detailMaxFiles"] },
  { title: "Timeline limits", help: "Limit reasoning, tool output and file diffs shown in transcripts.",
    keys: ["reasoningChars", "toolOutputChars", "toolResultChars", "commandChars", "diffSourceChars"] },
  { title: "Uploads", help: "Limit screenshot attachments to Architect messages.",
    keys: ["uploadMaxBytes", "maxAttachments"] },
];

export function runFieldInfo(key: Key): { label: string; help: string } {
  if (key === "mergeNeedsApproval") return { label: "Require approval to merge", help: "Merging into the base branch waits for your approval in the inbox." };
  if (key === "resumeDelaysMs") return { label: "Automatic resume delays", help: "Comma-separated milliseconds. Each entry is one resume after a crash or rate limit." };
  if (key === "publishedPorts") return { label: "Published container ports", help: "Comma-separated, distinct ports. Leave empty to publish none." };
  const spec: NumberSpec = RUN_NUMBER_SPECS[key];
  const help = `${spec.min.toLocaleString()}–${spec.max.toLocaleString()}${spec.unit ? ` ${spec.unit}` : ""}.`;
  return { label: spec.label, help: key === "raiseAfter" ? `Counts check failures or loop passes. ${help}` : help };
}

/** Malformed or empty tokens must not be interpreted as zero. */
export function parseRunInput(key: Key, raw: string): number | number[] {
  const integer = (token: string) => /^\d+$/.test(token.trim()) ? Number(token) : NaN;
  if (key === "publishedPorts" || key === "resumeDelaysMs") return raw.trim() ? raw.split(",").map(integer) : [];
  return integer(raw);
}
