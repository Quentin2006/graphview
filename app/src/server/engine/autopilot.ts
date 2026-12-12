// Auto-pilot approval policies: deterministic rules that answer held gates without the user.
// Off by default; every allowance is bounded per run, logged by the caller, and destructive
// commands are refused no matter what the allowlist says. Pure decisions only — run.ts records
// the log entry (atomically, re-checking the cap) and signals the gate.
import type { AutopilotKind, AutopilotRec } from "../../shared/runstate.ts";
import type { RunSettings } from "../../shared/settings.ts";
import type { GitRunner } from "./gitflow.ts";

export type AutopilotGate = { kind: AutopilotKind; text: string };
export type AutopilotDecision = { allow: true; rule: string } | { allow: false; reason: string };

/** Hard refusals: checked before the allowlist, never overridable by configuration. */
const DESTRUCTIVE: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgit\s+push\b[^;&|]*(?:--force(?:-with-lease)?\b|\s-[a-z]*f[a-z]*\b)/i, "force-push"],
  [/\bgit\s+push\b[^;&|]*(?:\bmain\b|\bmaster\b|HEAD:(?:main|master)\b)/i, "push to main branch"],
  [/\brm\s+-[a-z]*r[a-z]*f\b[^;&|]*\s(?:\/|~|\.\.|\$HOME\b|\.(?:\s|$|[;&|]))/i, "recursive delete of a root/home/parent path"],
  [/\brm\s+-[a-z]*f[a-z]*r\b[^;&|]*\s(?:\/|~|\.\.|\$HOME\b|\.(?:\s|$|[;&|]))/i, "recursive delete of a root/home/parent path"],
  [/\bmkfs(?:\.\w+)?\b/i, "filesystem creation"],
];

/** Why `text` must never be auto-approved, or null. */
export function destructiveReason(text: string): string | null {
  for (const [re, label] of DESTRUCTIVE) if (re.test(text)) return label;
  return null;
}

/**
 * Decide one gate. `used` is how many auto-approvals this run already spent; callers re-check
 * under their commit transaction so parallel nodes cannot both spend the last slot.
 * Milestone merges reach this only after the reviewer approved and the node's check passed
 * (the call site is past both), so the milestone rule needs no findings signal of its own.
 */
export function decideAutopilot(
  policy: Pick<RunSettings, "autopilotEnabled" | "autopilotMilestone" | "autopilotAllowlist" | "autopilotMaxPerRun">,
  used: number,
  gate: AutopilotGate,
): AutopilotDecision {
  if (!policy.autopilotEnabled) return { allow: false, reason: "auto-pilot is off" };
  if (used >= policy.autopilotMaxPerRun) return { allow: false, reason: `auto-pilot cap reached (${policy.autopilotMaxPerRun} per run)` };
  if (gate.kind === "milestone-merge") {
    return policy.autopilotMilestone
      ? { allow: true, rule: "milestone-merge" }
      : { allow: false, reason: "auto-pilot milestone merges are off" };
  }
  const destructive = destructiveReason(gate.text);
  if (destructive) return { allow: false, reason: `destructive command (${destructive}) is never auto-approved` };
  const match = policy.autopilotAllowlist.find((p) => p && gate.text.includes(p));
  return match
    ? { allow: true, rule: `allowlist:${match}` }
    : { allow: false, reason: "no allowlist pattern matches" };
}

/** Stored log entries: anything malformed is dropped (old docs carry none). */
export function normalizeAutopilot(raw: unknown): AutopilotRec[] {
  if (!Array.isArray(raw)) return [];
  const out: AutopilotRec[] = [];
  for (const r of raw) {
    if (!r || typeof r !== "object") continue;
    const x = r as Record<string, unknown>;
    if (typeof x.id !== "string" || typeof x.time !== "string" || typeof x.node !== "string"
      || typeof x.rule !== "string" || typeof x.text !== "string"
      || (x.kind !== "milestone-merge" && x.kind !== "held-command")) continue;
    const str = (v: unknown) => (typeof v === "string" ? v : undefined);
    out.push({
      id: x.id, time: x.time, node: x.node, kind: x.kind, rule: x.rule, text: x.text,
      ...(str(x.base) ? { base: str(x.base) } : {}),
      ...(str(x.baseSha) ? { baseSha: str(x.baseSha) } : {}),
      ...(str(x.mergeSha) ? { mergeSha: str(x.mergeSha) } : {}),
      ...(x.backend === "local" || x.backend === "github" ? { backend: x.backend } : {}),
      ...(str(x.undoneAt) ? { undoneAt: str(x.undoneAt) } : {}),
    });
  }
  return out;
}

/**
 * Undo a local milestone merge: put the base ref back at its pre-merge tip. Refuses when the
 * base moved since (tip no longer the merge commit — undoing would drop someone else's work)
 * or when the base branch is checked out in this repo (moving its ref would corrupt the worktree).
 */
export async function undoLocalMerge(args: {
  repo: string; base: string; baseSha: string; mergeSha: string; runner: GitRunner;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const { repo, base, baseSha, mergeSha, runner } = args;
  if (!base || base.startsWith("-") || base.includes("..") || /[\s~^:?*[]/.test(base))
    return { ok: false, error: `unsafe base branch name ${JSON.stringify(base)}` };
  const ref = `refs/heads/${base}`;
  const tip = await runner(["rev-parse", "--verify", ref], repo);
  if (!tip.ok || tip.stdout.trim() !== mergeSha)
    return { ok: false, error: `base ${base} moved since the auto-merge; undo refused` };
  const head = await runner(["symbolic-ref", "-q", "HEAD"], repo);
  if (head.ok && head.stdout.trim() === ref)
    return { ok: false, error: `base ${base} is checked out in ${repo}; undo refused` };
  const moved = await runner(["update-ref", ref, baseSha, mergeSha], repo);
  if (!moved.ok) return { ok: false, error: `git update-ref failed: ${moved.stderr.trim() || moved.stdout.trim()}` };
  return { ok: true };
}
