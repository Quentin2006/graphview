// Pure formatting for the Architect's read-only `inspect_run` tool. No engine, database or file access here:
// the caller gathers the graph, the run snapshot and (for a node) the transcript items and hands them over.
import type { Graph, GraphNode } from "../../shared/types.ts";
import type { LiveInboxItem, LiveNode, LiveRunState } from "../../shared/runstate.ts";
import type { ArchItem } from "./items.ts";
import { visibleCost } from "../../shared/observability.ts";
import { runSettings } from "./settings.ts";

const head = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** One whole-result cap for the tool: models have finite context, and transcripts can be enormous. */
// All lengths below are global run settings (see RunSettings), read each time a report is built.

/** Clip a whole report exactly once, at the end, so the reader knows what it did not see. */
export function capReport(report: string): string {
  const max = runSettings().reportMaxChars;
  if (report.length <= max) return report;
  const marker = "\n… [report truncated]";
  return `${report.slice(0, max - marker.length)}${marker}`;
}

const val = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;

const kindOf = (node: GraphNode): string => node.kind ?? "agent";

/** Status line of a node: the run may not have started it yet, in which case graph order still tells us it is waiting. */
function statusOf(live: LiveNode | undefined): string {
  if (!live) return "waiting (not started)";
  // Skipped nodes are a settled outcome, not a failure needing attention.
  const bits: string[] = [live.status === "skipped" ? "skipped (dead route; no attention needed)" : live.status];
  for (const [key, v] of [
    ["attempt", live.attempt !== undefined ? `${live.attempt}/${live.maxAttempts ?? "?"}` : undefined],
    ["exitCode", val(live.exitCode)],
    ["route", live.route],
    ["resumes", live.resumes !== undefined ? `${live.resumes}${live.maxResumes !== undefined ? `/${live.maxResumes}` : ""}` : undefined],
    ["lastModelError", live.lastModelError ? head(live.lastModelError, 300) : undefined],
    ["resumeAt", live.resumeAt],
    ["workspace", live.workspace],
    ["conversation", live.conversationId !== null && live.conversationId !== undefined ? String(live.conversationId) : undefined],
  ] as Array<[string, string | undefined]>) {
    if (v !== undefined) bits.push(`${key}=${v}`);
  }
  return bits.join(" ");
}

function filesLine(files: string[] | undefined, max: number): string {
  const list = files ?? [];
  if (!list.length) return "outputFiles: 0";
  return `outputFiles: ${list.length}${list.length > max ? ` (first ${max})` : ""}: ${head(list.slice(0, max).join(", "), 2_000)}`;
}

/** What the node cost and when it settled, one line, only when the run recorded either. */
function usageLine(live: LiveNode | undefined, limit: number): string | undefined {
  if (!live) return undefined;
  const u = live.usage;
  const cost = visibleCost(u);
  const bits = [
    // known=false means no usage snapshot was ever captured (old runs): say so instead of showing 0.
    u ? `usage: ${u.known ? `${u.totalTokens} tokens (in ${u.input}, out ${u.output}, cacheRead ${u.cacheRead}, cacheWrite ${u.cacheWrite})` : "unknown"}` : undefined,
    live.finishedAt ? `finishedAt: ${live.finishedAt}` : undefined,
    cost > 0 ? `cost: $${cost.toFixed(6)}` : undefined,
    live.segments?.length ? `active time: ${Math.round(live.segments.reduce((sum, s) => sum + Math.max(0, (Date.parse(s.endedAt ?? new Date().toISOString()) || Date.now()) - (Date.parse(s.startedAt) || Date.now())), 0) / 1000)}s` : undefined,
  ].filter((b): b is string => !!b);
  return bits.length ? head(bits.join(" "), limit) : undefined;
}

/** One block per node, identical in the overview and the detail view apart from the clipping limits. */
export function formatNode(node: GraphNode, live: LiveNode | undefined, detail: boolean): string {
  const rs = runSettings();
  const limit = detail ? rs.detailChars : rs.summaryChars;
  const lines = [
    `## ${node.id} — ${node.title} [${kindOf(node)}]`,
    `status: ${statusOf(live)}`,
    filesLine(live?.outputFiles, detail ? rs.detailMaxFiles : rs.overviewMaxFiles),
    usageLine(live, limit),
  ].filter((l): l is string => l !== undefined);
  if (live?.failure) lines.push(`failure:\n${head(live.failure, detail ? rs.detailChars : rs.failureChars)}`);
  if (live?.summary) lines.push(`summary:\n${head(live.summary, limit)}`);
  return lines.join("\n");
}

function formatInbox(items: readonly LiveInboxItem[]): string {
  if (!items.length) return "inbox: (none)";
  return `inbox (${items.length}):\n${items.map((i) => `- ${i.kind}${i.resolved ? " (resolved)" : ""} node=${i.node} reason=${head(i.reason ?? "", 200)}: ${head(i.text, 800)}`).join("\n")}`;
}

/** The overview: graph status, every node in graph order, then all unresolved questions/failures. */
export function formatRunOverview(graph: Graph, run: LiveRunState | null): string {
  const header = `run: ${run ? run.status : "This graph has not run yet"}`;
  const blocks = graph.nodes.map((n) => formatNode(n, run?.nodes[n.id], false));
  const inbox = formatInbox((run?.inbox ?? []).filter((i) => !i.resolved));
  return capReport([header, "", ...blocks.flatMap((b) => [b, ""]), inbox].join("\n"));
}

/** Unknown ids get a helpful error rather than an empty report. */
export function formatUnknownNode(graph: Graph, nodeId: string): string {
  const ids = graph.nodes.map((n) => n.id);
  return `Unknown node "${nodeId}". Valid ids: ${ids.length ? ids.join(", ") : "(the graph has no nodes)"}`;
}

/** A tool item's one-line call plus a clipped result/output (from buildItems, so it matches the UI). */
function formatToolItem(item: Extract<ArchItem, { kind: "tool" }>): string {
  const tail = item.output || item.result || "";
  const status = `status: ${item.status}${item.exitCode !== undefined ? ` (exit ${item.exitCode})` : ""}`;
  return `[tool ${item.name}] ${item.summary} -> ${status}${tail ? `\n${head(tail, runSettings().transcriptTextChars)}` : ""}`;
}

function formatTranscriptItem(item: ArchItem): string | undefined {
  switch (item.kind) {
    case "user": return `user: ${head(item.text, runSettings().transcriptTextChars)}`;
    case "ai": return `ai: ${head(item.text, runSettings().transcriptTextChars)}`;
    case "sys": return `sys: ${head(item.text, runSettings().transcriptTextChars)}`;
    case "tool": return formatToolItem(item);
    // Reasoning is not useful when debugging a run and can be huge; one line is enough.
    case "reasoning": return item.text.trim() ? `reasoning: ${head(item.text.split("\n")[0]!, 200)}` : undefined;
  }
}

/**
 * The detail view: one node's block, ALL its inbox items (including resolved ones), then the last `limit`
 * transcript items. The first user message is the node's actual instructions, so it is always shown even when
 * it is older than the requested window.
 */
export function formatNodeDetail(
  graph: Graph, run: LiveRunState | null, nodeId: string, items: readonly ArchItem[], limit: number,
): string {
  const node = graph.nodes.find((n) => n.id === nodeId);
  if (!node) return formatUnknownNode(graph, nodeId);
  const live = run?.nodes[nodeId];
  const nodeBlock = formatNode(node, live, true);
  const inbox = formatInbox((run?.inbox ?? []).filter((i) => i.node === nodeId));
  const kind = kindOf(node);
  const conversation = live?.conversationId ?? null;
  let transcript: string;
  if (conversation === null) {
    transcript = "transcript: no conversation for this node (its output tail is in summary/failure above)";
  } else {
    const rendered = items.map((i) => ({ id: i.id, text: formatTranscriptItem(i) })).filter((i): i is { id: string; text: string } => !!i.text);
    // The first user item is the node's actual instructions (ids starting with "e" can be AI/sys entries).
    const firstIdx = items.findIndex((i) => i.kind === "user");
    const first = firstIdx >= 0 ? rendered.find((i) => i.id === items[firstIdx]!.id) : undefined;
    const keepFirst = first && !rendered.slice(-limit).some((i) => i.id === first.id) ? [first] : [];
    const picked = [...keepFirst, ...rendered.slice(-limit)];
    const omitted = Math.max(0, rendered.length - limit - keepFirst.length);
    transcript = `transcript (last ${limit} items${omitted ? `, ${omitted} earlier items omitted` : ""}, conversation ${conversation}):\n${picked.map((i) => i.text).join("\n") || "(no transcript items)"}`;
  }
  return capReport([nodeBlock, "", inbox, "", transcript].join("\n"));
}
