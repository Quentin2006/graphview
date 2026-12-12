// Auto-pilot approval policies: deterministic rules that answer held gates without the user.
// Off by default; every allowance is bounded per run, logged by the caller, and destructive
// commands are refused no matter what the allowlist says. run.ts records the log entry
// (atomically, re-checking the cap) and signals the gate.
import { realpathSync } from "node:fs";
import { dirname, sep } from "node:path";
import type { AutopilotKind, AutopilotRec } from "../../shared/runstate.ts";
import type { RunSettings } from "../../shared/settings.ts";
import type { GitRunner } from "./gitflow.ts";

export type AutopilotGate = { kind: AutopilotKind; text: string };
export type AutopilotDecision = { allow: true; rule: string } | { allow: false; reason: string };

/** Hard refusals: checked before the allowlist, never overridable by configuration. */
const DESTRUCTIVE: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bgit\s+push\b[^;&|]*(?:--force(?:-with-lease)?\b|\s-[a-z]*f[a-z]*\b)/i, "force-push"],
  [/\bgit\s+push\b[^;&|]*(?:--all\b|--branches\b|\bmain\b|\bmaster\b|HEAD:(?:main|master)\b)/i, "push to main branch"],
  [/\bmk(?:e2)?fs(?:\.\w+)?\b/i, "filesystem creation"],
];

/**
 * One shell line as argv, or null when it uses anything a shell would act on beyond a single
 * simple command: chaining, pipes, redirections, substitutions, expansions, globs, comments,
 * escapes or leading assignments. Quoted text is literal (except $ and ` in double quotes).
 */
function simpleCommands(text: string): string[][] | null {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let hasWord = false;
  const pushWord = () => { if (hasWord) { words.push(word); word = ""; hasWord = false; } };
  const pushCommand = () => { pushWord(); if (words.length) commands.push(words); words = []; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (c === "'") {
      hasWord = true;
      for (i++; i < text.length && text[i] !== "'"; i++) word += text[i];
      if (i >= text.length) return null; // unterminated quote
      continue;
    }
    if (c === '"') {
      hasWord = true;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === "\\" && i + 1 < text.length) {
          const next = text[i + 1]!;
          if (next === "\n") return null;
          // Bash drops \ only before $, `, " or \; before anything else the backslash is literal.
          if ('$`"\\'.includes(next)) { word += next; i++; }
          else word += "\\";
          continue;
        }
        if (text[i] === "$" || text[i] === "`") return null; // expansion / substitution
        word += text[i];
      }
      if (i >= text.length) return null;
      continue;
    }
    if (c === "\\") return null; // escapes make the argv ambiguous
    if (c === "$" || c === "`" || c === "~" || c === "*" || c === "?" || c === "[" || c === "]") return null; // expansion / glob
    if (c === " " || c === "\t") { // bash IFS whitespace is only space/tab/newline
      pushWord();
      continue;
    }
    if (/\s/.test(c)) return null; // newline (chaining) and CR/VT/FF/NBSP (bash would not split): refuse
    if (";&|()<>{}".includes(c)) return null; // chaining, redirection or grouping
    if (c === "#" && !hasWord) return null; // comment: refuse rather than guess what runs
    hasWord = true;
    word += c;
  }
  pushCommand();
  if (commands.length === 0) return null;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(commands[0]![0] ?? "")) return null; // VAR=value prefix
  return commands;
}

const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh", "mksh", "ash", "fish"]);

/** The script body of `sh -c …`, `bash -lc …` or `eval …`, or undefined when argv is not that. */
function scriptBody(argv: string[]): string | undefined {
  const name = (argv[0] ?? "").split("/").pop()!;
  if (name === "eval") return argv.slice(1).join(" ");
  if (!SHELLS.has(name)) return undefined;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--" || !a.startsWith("-") || a === "-") return undefined;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(a)) return argv[i + 1];
  }
  return undefined;
}

/** Every simple command in `text`, with shell script bodies unwrapped. Null when unparseable. */
function simpleArgv(text: string, depth = 0): string[][] | null {
  if (depth > 4) return null;
  const parsed = simpleCommands(text);
  if (!parsed) return null;
  const out: string[][] = [];
  for (const argv of parsed) {
    const body = scriptBody(argv);
    if (body === undefined) { out.push(argv); continue; }
    const inner = simpleArgv(body, depth + 1);
    if (!inner) return null;
    out.push(...inner);
  }
  return out;
}

/**
 * Physical path of `p`: symlinks in existing components are resolved (realpath), any
 * non-existent tail is kept under the resolved parent. Components are walked in order, so
 * `..` applies to the physical parent (`link/../x` where link points out stays out) and is
 * collapsed immediately: carrying a literal `..` would hide it behind a later dangling or
 * looping component whose realpath fails (`sub/../../dangling` is outside even though the
 * unresolved string starts with the root).
 */
function realPathOf(p: string): string {
  if (!p.startsWith(sep)) p = `${process.cwd()}/${p}`;
  let cur: string = sep;
  for (const part of p.split(sep)) {
    if (!part || part === ".") continue; // empty parts cover trailing/double slashes
    if (part === "..") { cur = dirname(cur); continue; }
    const next = cur === sep ? `${sep}${part}` : `${cur}/${part}`;
    try { cur = realpathSync(next); } catch { cur = next; }
  }
  return cur;
}

/** True when an rm target (relative to `root`) physically lands outside `root`. */
function resolvesOutsideRoot(target: string, root: string): boolean {
  const abs = target.startsWith(sep) ? target : `${root.replace(/\/+$/, "")}/${target}`;
  const resolved = realPathOf(abs.replace(/\/+$/, "") || sep);
  const rootReal = realPathOf(root);
  return resolved !== rootReal && !resolved.startsWith(rootReal.endsWith(sep) ? rootReal : `${rootReal}${sep}`);
}

/** Why a recursive-force rm is destructive (root, home, parent, cwd, glob, .git, or a target resolving outside `root`), or null. */
function rmWordsReason(words: string[], root?: string): string | null {
  const at = words.findIndex((w) => /^(?:.*\/)?rm$/.test(w));
  if (at < 0) return null;
  let recursive = false;
  let force = false;
  const targets: string[] = [];
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--") { targets.push(...words.slice(i + 1)); break; }
    if (w.length > 2 && w.startsWith("--")) {
      if ("--recursive".startsWith(w)) recursive = true;
      else if ("--force".startsWith(w)) force = true;
    } else if (/^-[A-Za-z]+$/.test(w)) {
      if (/[rR]/.test(w)) recursive = true;
      if (w.includes("f")) force = true;
    } else targets.push(w);
  }
  if (!recursive || !force) return null;
  // A cwd changer before rm (env -C/--chdir, git -C, sudo -D, chroot) makes relative targets
  // resolve somewhere else than the root we were given, so refuse rather than guess.
  if (words.slice(0, at).some((w) =>
    w === "chroot" || w === "-C" || w === "-D" || /^-C./.test(w) || w === "--chdir" || w.startsWith("--chdir=")))
    return "recursive delete after a directory change";
  const dangerous = (t: string) =>
    t === "." || t === ".." || t === "/" || t === "~"
    || t.startsWith("./") || t.startsWith("../") || t.startsWith("/") || t.startsWith("~")
    || /^\$(?:\{?HOME)/.test(t) || t.includes(".git") || /[*?[]/.test(t)
    // Without the project root a slashed target cannot be shown to stay inside (a symlinked
    // component would be followed by rm, e.g. `rm -rf build/` where build -> outside).
    || (root === undefined && t.includes("/"));
  if (targets.some(dangerous)) return "recursive delete of a root/home/parent path";
  if (root !== undefined && targets.some((t) => resolvesOutsideRoot(t, root)))
    return "recursive delete of a path resolving outside the project root";
  return null;
}

/** rm check over the raw line, so $HOME/${…} targets are still seen when argv parsing refuses it. */
function rmReason(text: string, root?: string): string | null {
  for (const segment of text.replace(/[<>]+&?/g, " ").split(/[;&|\n()`]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean)
      .map((w) => w.replace(/^\\/, "").replace(/^["']+/, "").replace(/["']+$/, ""));
    const reason = rmWordsReason(words, root);
    if (reason) return reason;
  }
  return null;
}

/**
 * Destructive check on parsed argv (so quoting like '--for'ce, `git -c … push -f`, a forced
 * `+refspec` or `--mirror` cannot spell past the raw-text patterns above). The raw patterns
 * stay as a backstop for lines argv parsing refuses.
 */
function argvDestructiveReason(argv: string[]): string | null {
  const name = (argv[0] ?? "").split("/").pop()!;
  if (name === "mkfs" || name.startsWith("mkfs.") || name === "mke2fs") return "filesystem creation";
  if (name !== "git") return null;
  // Find the push subcommand, skipping git global options (-c/-C/--git-dir/… take a value).
  let pushAt = -1;
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "push") { pushAt = i; break; }
    if (["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(a)) { i++; continue; }
    if (a.startsWith("-")) continue;
    break; // first non-option word is some other subcommand
  }
  if (pushAt < 0) return null;
  // Long options may be abbreviated (--for, --mirr…); match both spellings.
  const long = (a: string, option: string) => a.startsWith(option) || (a.startsWith("--") && option.startsWith(a));
  let options = true;
  let tags = false;
  const positional: string[] = [];
  for (const a of argv.slice(pushAt + 1)) {
    if (a === "--") { options = false; continue; }
    if (options && a.startsWith("-") && a !== "-") {
      if (long(a, "--force")) return "force-push";
      if (long(a, "--mirror")) return "mirror push";
      if (long(a, "--all") || long(a, "--branches")) return "push of all branches";
      if (long(a, "--delete") || /^-[A-Za-z]*d[A-Za-z]*$/.test(a)) return "push deleting a remote branch";
      if (long(a, "--tags")) tags = true;
      if (/^-[A-Za-z]*f[A-Za-z]*$/.test(a)) return "force-push";
      continue;
    }
    if (a.startsWith("+")) return "force-push"; // forced refspec, e.g. +release or +HEAD:main
    positional.push(a);
  }
  // The first positional is the remote; every later one is a refspec (or a bare ref).
  const refspecs = positional.slice(1);
  for (const a of refspecs) {
    if (a.includes("*")) return "push of a glob refspec";
    if (a === ":") return "push of matching branches";
    const dest = (a.includes(":") ? a.slice(a.indexOf(":") + 1) : a).replace(/^refs\/heads\//, "");
    if (dest === "HEAD" || dest === "@") return "push of the current branch";
    if (dest === "main" || dest === "master") return "push to main branch";
  }
  // No refspec pushes the current branch (or all of them with --all/--branches, already refused).
  if (refspecs.length === 0 && !tags) return "push without an explicit refspec";
  return null;
}

/** Why `text` must never be auto-approved, or null. `root` is the command's project root/cwd. */
export function destructiveReason(text: string, root?: string): string | null {
  for (const [re, label] of DESTRUCTIVE) if (re.test(text)) return label;
  const raw = rmReason(text, root);
  if (raw) return raw;
  const commands = simpleArgv(text);
  if (commands) for (const argv of commands) {
    const reason = argvDestructiveReason(argv) ?? rmWordsReason(argv, root);
    if (reason) return reason;
  }
  return null;
}

const equalArgv = (a: string[], b: string[]) => a.length === b.length && a.every((w, i) => w === b[i]);

/** An allowlist entry is usable only when it parses to exactly one simple command. */
function allowlistArgv(pattern: string): string[] | null {
  const parsed = simpleArgv(pattern);
  return parsed && parsed.length === 1 ? parsed[0]! : null;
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
  root?: string,
): AutopilotDecision {
  if (!policy.autopilotEnabled) return { allow: false, reason: "auto-pilot is off" };
  if (used >= policy.autopilotMaxPerRun) return { allow: false, reason: `auto-pilot cap reached (${policy.autopilotMaxPerRun} per run)` };
  if (gate.kind === "milestone-merge") {
    return policy.autopilotMilestone
      ? { allow: true, rule: "milestone-merge" }
      : { allow: false, reason: "auto-pilot milestone merges are off" };
  }
  const destructive = destructiveReason(gate.text, root);
  if (destructive) return { allow: false, reason: `destructive command (${destructive}) is never auto-approved` };
  const commands = simpleArgv(gate.text);
  if (!commands) return { allow: false, reason: "not one plain command: chaining, substitution, redirection or expansion is never auto-approved" };
  let rule: string | undefined;
  for (const argv of commands) {
    const hit = policy.autopilotAllowlist.find((p) => {
      const want = p ? allowlistArgv(p) : null;
      return want !== null && equalArgv(want, argv);
    });
    if (!hit) return { allow: false, reason: "no allowlist entry matches the whole command" };
    rule ??= hit;
  }
  return rule ? { allow: true, rule: `allowlist:${rule}` } : { allow: false, reason: "no allowlist entry matches the whole command" };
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
 * or when any worktree has the base checked out (moving its ref would leave that worktree dirty).
 *
 * shortcut: the worktree check and the ref move cannot be one atomic step in git (a checkout
 * takes no ref lock), so the move is re-checked afterwards and rolled back with a
 * compare-and-swap when a worktree grabbed the base in between. Residual: a worktree that
 * checks out while the ref transiently sits at the pre-merge tip may still be left dirty by
 * that rollback — a window of two git calls. Revisit if git ever makes this atomic.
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
  // True = base checked out somewhere, string = the listing itself failed.
  const checkedOut = async (): Promise<boolean | string> => {
    const listed = await runner(["worktree", "list", "--porcelain", "-z"], repo);
    if (!listed.ok) return `git worktree list failed: ${listed.stderr.trim() || listed.stdout.trim()}`;
    return listed.stdout.split("\0\0").some((entry) => entry.split("\0").includes(`branch ${ref}`));
  };
  const pre = await checkedOut();
  if (typeof pre === "string") return { ok: false, error: pre };
  if (pre) return { ok: false, error: `base ${base} is checked out in a worktree; undo refused` };
  const moved = await runner(["update-ref", ref, baseSha, mergeSha], repo);
  if (!moved.ok) return { ok: false, error: `git update-ref failed: ${moved.stderr.trim() || moved.stdout.trim()}` };
  // A worktree may have checked the base out between the check above and the move; undo the
  // move (compare-and-swap back) rather than leave that worktree dirty under a moved ref.
  const post = await checkedOut();
  if (post === true || typeof post === "string") {
    const rolled = await runner(["update-ref", ref, mergeSha, baseSha], repo);
    const why = post === true
      ? `base ${base} was checked out in a worktree during undo; ref move rolled back`
      : `${post}; ref move rolled back unverified`;
    return { ok: false, error: rolled.ok ? why : `${why}, but the rollback failed: ${rolled.stderr.trim() || rolled.stdout.trim()}` };
  }
  return { ok: true };
}
