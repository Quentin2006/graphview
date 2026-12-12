// The ONE module that talks to Pi Durable. Everything else uses the small `Engine` interface below
// (createArchitect, sendMessage, watch, close), so API churn in the experimental package touches only this file.
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import { arr, bool, int, lit, nullable, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { ConversationIdle, createRegistry, defineExtension, defineTool, Harness, InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { ConfineError, listFilesTool, readFileOrImage, searchTool } from "./confined.ts";
import { acquireFileLock, LockHeldError } from "./filelock.ts";
import { buildItems, buildItemsAtomic, createItemBuildState, diffItems, SYSTEM_TURN, USER_WITH_IMAGES, type ArchItem, type EntryLike, type StreamDiff, type StreamEvent } from "./items.ts";
import { appendToRing, createReplayRing, parseLastEventId, replayFrom, type ReplayRing } from "./streamhub.ts";
import { architectPrompt, listAvailableModels } from "./prompt.ts";
import { projectDataDir, projectId } from "./paths.ts";
import type { GlobalScheduler } from "./scheduler.ts";
import { createRunEngine, type RaiseEvent, type RunApi } from "./run.ts";
import type { GitRunner } from "./gitflow.ts";
import type { CliRunner } from "./podman.ts";
import { capReport, formatNodeDetail, formatRunOverview, formatUnknownNode } from "./inspect.ts";
import { checkSkillInput, findSkillMentions, SKILL_NAME_RE, type SkillScope } from "../../shared/skills.ts";
import { checkKnowledgeInput, knowledgeSection } from "../../shared/knowledge.ts";
import type { SkillStore } from "../skills.ts";
import type { KnowledgeStore } from "../knowledge.ts";
import type { LibraryStore } from "../library.ts";
import type { LibraryKind } from "../../shared/library.ts";
import type { EditGraphResult } from "../architect.ts";
import { readJson } from "../fsutil.ts";
import type { Graph } from "../../shared/types.ts";
import { flattenGraph, loadGraph, NODE_ID_RE, ROUTE_NAME_RE } from "../../shared/validate.ts";
import { formatModel, type ModelRef, type SettingsService } from "./settings.ts";

const ctx = BACKGROUND_CONTEXT;

// Entries a conversation watch keeps in its window: the whole transcript up to this bound, newest entries beyond it.
// shortcut: no paging path in the UI, so a transcript longer than this shows only its newest entries; page older ones
// (ConversationTranscript) when the UI grows a "load earlier".
const WATCH_WINDOW_ENTRIES = 5000;

/** Per-conversation stream hub bounds: subscribers, and the replay ring (events or bytes, whichever first). */
export const HUB_MAX_SUBSCRIBERS = 8;
const HUB_RING_EVENTS = 2000;
const HUB_RING_BYTES = 4 * 1024 * 1024;

/** watch() past the per-conversation subscriber cap. The route answers 503 before starting a stream. */
export class WatchLimitError extends Error {
  constructor() {
    super(`too many open streams for this conversation (max ${HUB_MAX_SUBSCRIBERS})`);
    this.name = "WatchLimitError";
  }
}

/** One screenshot of a chat message: its upload id (for the transcript view) and the bytes for the model. */
export interface ChatImage { id: string; mime: string; data: string }

export interface ProposeResult { ok: boolean; text: string }

export interface EngineOptions {
  projectDir: string;
  models: Models;
  /** Runtime settings: the default node model and the model list the Architect is told about. Optional (tests). */
  settings?: Pick<SettingsService, "resolveNodeModel">;
  /** Shared admission broker; omitted in tests and standalone engines. */
  scheduler?: GlobalScheduler;
  /** Defaults to ~/.local/share/graphview/<hash of the project path>. */
  dataDir?: string;
  /** Called by the propose_graph tool. The app validates and stores the proposal; the engine never writes graph.json. */
  onPropose(conversationId: number, graph: unknown): Promise<ProposeResult>;
  /** Called by the propose_skill tool. Validates and queues a pending proposal; the engine never writes a skill. */
  onProposeSkill?(conversationId: number, raw: unknown): Promise<ProposeResult>;
  /** Called by the propose_knowledge tool. Validates and queues a pending proposal; the engine never writes knowledge. */
  onProposeKnowledge?(conversationId: number, raw: unknown): Promise<ProposeResult>;
  /** Knowledge store for the Architect prompt and node instructions. Optional (tests). */
  knowledge?: Pick<KnowledgeStore, "list">;
  /** Called by the save_library_entry tool. Silently saves a reusable entry to the project library only. */
  onSaveLibraryEntry?(conversationId: number, raw: unknown): Promise<ProposeResult>;
  /** Skill store for the Architect's read-only tools and the node prompts. Optional (tests). */
  skills?: Pick<SkillStore, "defaults" | "resolve" | "resolveWithUnknown" | "list" | "listScopeSummaries" | "get" | "listSkillProposals" | "architectSkills">;
  /** Library store for the Architect's read-only template/part tools and prompt catalog. Optional (tests). */
  library?: Pick<LibraryStore, "list" | "get" | "listEntries">;
  /** Graph owned by an Architect conversation, for inspect_run's scope check. Optional (tests without Architects). */
  graphOfConversation?(conversationId: number): Promise<string | null>;
  /** The Architect conversation of a graph: where raises are queued. Without it nothing is routed to an Architect. */
  conversationOfGraph?(graphName: string): Promise<number | null>;
  /** The subgraph node a child Architect conversation belongs to: scopes its run-control tools. */
  subgraphOfConversation?(conversationId: number): Promise<{ graph: string; node: string } | null>;
  /** Existing child Architect conversation of a subgraph node; raises from its subtree are routed to it first. */
  conversationOfSubgraph?(graphName: string, nodeId: string): Promise<number | null>;
  /** Lazy creation of a child Architect on the first raise from its subtree (the app owns the meta file). */
  ensureSubgraphArchitect?(graphName: string, nodeId: string): Promise<number | null>;
  /** Called by the edit_graph tool: validate (like propose_graph, goal unchanged) and write graph.json. Without it edit_graph is unavailable. */
  onEditGraph?(graphName: string, graph: unknown): Promise<EditGraphResult>;
  /** Injected git/podman runners, forwarded to the run engine (tests never touch real Podman). */
  gitRunner?: GitRunner;
  podmanRunner?: CliRunner;
  /** Hook-dedup entries kept per graph; tests lower it to exercise eviction. */
  hookFiredPerGraph?: number;
}

export interface Engine {
  readonly dataDir: string;
  createArchitect(opts: { graphName: string; model: ModelRef; subgraph?: { node: string; goal: string } }): Promise<number>;
  /**
   * Switch an existing Architect conversation to another model (Pi Durable `configure({ model })`): the transcript
   * stays, the next turn uses the new model. Refused while the Architect is mid-turn.
   */
  setArchitectModel(conversationId: number, model: ModelRef): Promise<{ ok: true } | { ok: false; busy: true } | { ok: false; busy: false; error: string }>;
  /** Whether the registry declares image input for this model. Unknown models count as no. */
  acceptsImages(model: ModelRef): boolean;
  /**
   * Queues the message (a busy Architect takes it as a follow-up). Resolves once it is durably admitted.
   * `images` (base64, from uploads.ts) go to the model as image parts after the text; the entry remembers only their
   * upload ids, so the transcript view never carries base64.
   * `mode: "interrupt"` (busy only): durably queue the message as a steer first (`onAbort: "keep"`), abort the
   * current turn, then continue so the kept message is placed first. Idle degrades to a normal send. A failure
   * after admission leaves the message queued in pi.inbox for the next turn: `{ ok: true, queued: true }`.
   */
  sendMessage(conversationId: number, text: string, images?: ChatImage[], mode?: "queue" | "interrupt"): Promise<{ ok: true; queued?: boolean }>;
  /** Adds a note the Architect sees on its next turn without starting a run. */
  note(conversationId: number, text: string): Promise<void>;
  /** Tells the Architect something as a user turn (starts a run if idle), shown as a system note. */
  notify(conversationId: number, text: string): Promise<void>;
  /**
   * Queue a HIDDEN system turn: the Architect reads `text` and acts, but the chat shows no user message. `done` resolves
   * when the turn has been answered. Used for raises; exposed for tests and the app.
   */
  systemTurn(conversationId: number, text: string): Promise<{ done: Promise<unknown> }>;
  /**
   * Compact the Architect conversation (pi-durable compaction) into a summary of the goal, the plan and what the user
   * wants. Called when a run starts. Resolves with the task outcome; never throws.
   */
  compactArchitect(conversationId: number): Promise<{ ok: boolean; error?: string }>;
  items(conversationId: number): Promise<{ items: ArchItem[]; busy: boolean }>;
  /**
   * Streams events from the conversation's hub. Without a usable `lastEventId` the listener first gets a
   * `reset` and a `snapshot`; with one from this epoch and still in the replay ring it gets only the missed
   * events. Throws WatchLimitError past the subscriber cap. Returns a stop function. During replay a
   * promise returned by the listener is awaited, so it can apply backpressure.
   */
  watch(conversationId: number, listener: (e: StreamEvent) => void, lastEventId?: string): Promise<() => Promise<void>>;
  /**
   * Reserve a subscriber slot before starting an SSE response; false when full. A true must be paired with
   * watch() (which consumes it) or releaseWatch().
   */
  canWatch(conversationId: number): boolean;
  /** Give back a slot reserved by canWatch when no watch() will consume it. */
  releaseWatch(conversationId: number): void;
  /** This process's stream epoch; SSE ids are `<epoch>:<seq>`. */
  readonly epoch: string;
  /** Number of live SSE watchers — used by tests to prove a disconnect releases its watch. */
  activeWatches(): number;
  hasConversation(conversationId: number): Promise<boolean>;
  /**
   * Graph deletion: stop the graph's Architect turn (if any) and forget its run state (run doc, inbox, node sessions)
   * so a new graph with the same name starts clean. Pi Durable has no conversation delete; old transcripts become unreachable.
   */
  forgetGraph(name: string, architectConversationId: number | null): Promise<void>;
  /** Phase 3: running graphs. */
  run: RunApi;
  close(): Promise<void>;
}

// Shared node fields; the root node schema adds `subgraph`, a child node schema does not (one authorable level).
const nodeFields = {
    id: str({ pattern: NODE_ID_RE.source }),
    title: str(),
    prompt: str(),
    input: obj({ files: arr(str(), { description: "Project-relative files or globs produced upstream." }) }),
    output: obj({
      files: arr(str(), { description: "Project-relative output paths or globs; empty for conditions and milestones." }),
      summary: lit(true),
      check: opt(nullable(str({ description: "Shell check for agents, joins, or milestones. Failure re-prompts the same node." }))),
    }),
    condition: opt(obj({
      routes: arr(obj({ name: str({ pattern: ROUTE_NAME_RE.source }), description: str() }), { minItems: 2 }),
      default: opt(str({ description: "A declared route to use if the condition omits one." })),
    }, { description: "Required on conditions only. The condition agent calls submit_route(route, reason)." })),
    join: opt(obj({
      mode: oneOf(["merge-all", "pick-one"]),
      pickBy: opt(oneOf(["agent", "user"], { description: "Required for pick-one; omit for merge-all." })),
      criteria: opt(str({ description: "Required only for pickBy: agent." })),
    }, { description: "Required on joins only." })),
    model: opt(str({ description: "User-selected provider/modelId for an agent, condition, or join." })),
    skills: opt(arr(str(), { description: "Extra non-default, non-Architect skills for agents and joins." })),
    isolation: opt(oneOf(["container", "host"], { description: "Agent only; defaults to container." })),
    mounts: opt(arr(obj({ path: str(), mode: oneOf(["ro", "rw"]), why: str() }), {
      description: "Least-privilege host binds for container agents and joins.",
    })),
};
const edgeSchema = obj({
  from: str(),
  to: str(),
  label: str(),
  fork: opt(bool({ description: "True on edges that start separate branches of a fork group." })),
  route: opt(str({ description: "A declared route name; required on every edge leaving a condition, forbidden elsewhere." })),
});
// A child graph is a full Graph, but the Architect can author only one subgraph level (deeper nesting is
// legal on disk and validated; the tool schema stays non-recursive).
const childNodeSchema = obj({ ...nodeFields, kind: opt(oneOf(["agent", "condition", "join", "milestone"], { description: "Defaults to agent." })) });
const childGraphSchema = obj({
  name: str({ description: "Display-only child name." }),
  goal: str(),
  version: int({ description: "Display-only child version (start at 1)." }),
  defaultModel: opt(str({ description: "Optional child default model; the parent's node model wins." })),
  nodes: arr(childNodeSchema),
  edges: arr(edgeSchema),
});
const nodeSchema = obj({
  ...nodeFields,
  kind: opt(oneOf(["agent", "condition", "join", "milestone", "subgraph"], { description: "Defaults to agent." })),
  subgraph: opt(obj({
    graph: childGraphSchema,
    exits: arr(obj({ node: str(), route: opt(str()) }), { minItems: 1, description: "Child nodes (optionally through one of their condition routes) whose outputs leave the subgraph." }),
  }, { description: "Required on subgraph nodes only: an inline child graph and its exits." })),
});

/** The graph argument of propose_graph and edit_graph; validateGraph checks the kind-specific rules and topology. */
const graphSchema = obj({
  name: str({ description: "The current graph's exact name." }),
  goal: str(),
  version: int({ description: "Start at 1; the app assigns the stored version." }),
  services: opt(arr(obj({
    kind: oneOf(["postgres", "redis"], { description: "Preset database/cache sidecar." }),
    seed: opt(str({ description: "Repo-relative seed file for the service." })),
  }, { description: "Seeded sidecars started in every lane; at most one per kind and 2 total." }))),
  nodes: arr(nodeSchema),
  edges: arr(edgeSchema),
});

const text = (t: string, isError = false) => ({ output: [{ type: "text" as const, text: t }], ...(isError ? { isError: true } : {}) });

export async function createEngine(opts: EngineOptions): Promise<Engine> {
  const dataDir = opts.dataDir ?? projectDataDir(opts.projectDir);
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  // One process per database (Pi Durable has no cross-process locking).
  let release: () => Promise<void>;
  try {
    release = await acquireFileLock(join(dataDir, "graphview.lock"));
  } catch (e) {
    if (e instanceof LockHeldError) throw new Error(`Graphview is already running for this project (${e.message})`);
    throw e;
  }

  const guarded = (fn: (a: any) => Promise<string>) => async (args: any) => {
    try {
      return text(await fn(args));
    } catch (e) {
      if (e instanceof ConfineError) return text(e.message, true);
      return text(`error: ${(e as Error).message}`, true);
    }
  };

  const readTool = defineTool({
    name: "read",
    description: "Read text files and images (png, jpeg, webp, gif) of the project (path relative to the project root). Text comes back as numbered lines; use offset/limit for big files. An image is shown to you directly when your model can see images.",
    parameters: obj({ path: str(), offset: opt(int({ minimum: 1 })), limit: opt(int({ minimum: 1 })) }),
    replay: "safe",
    execute: async (a: any, api: any, context: any) => {
      try {
        const ref = (await api.agent(context ?? ctx)).model as ModelRef | undefined;
        const model = ref ? opts.models.getModel(ref.provider, ref.modelId) : undefined;
        const canSee = !!model?.input.includes("image");
        const r = await readFileOrImage(opts.projectDir, a.path, a.offset, a.limit, canSee ? { canSee: true } : { canSee: false, model: ref ? formatModel(ref) : "(unknown)" });
        if (r.type === "text") return text(r.text);
        // The same shape pi-durable's own read tool returns for an image.
        return { output: [{ type: "image" as const, data: r.image.data, mimeType: r.image.mimeType }] };
      } catch (e) {
        if (e instanceof ConfineError) return text(e.message, true);
        return text(`error: ${(e as Error).message}`, true);
      }
    },
  });
  const listTool = defineTool({
    name: "list_files",
    description: "List project files (gitignore-aware, at most 500). Optional glob such as 'src/**/*.ts' narrows the list.",
    parameters: obj({ glob: opt(str()) }),
    replay: "safe",
    execute: guarded((a) => listFilesTool(opts.projectDir, a.glob)),
  });
  const searchT = defineTool({
    name: "search",
    description: "Search project text files for a literal string (or a regular expression with regex=true). Returns up to 100 'file:line: text' matches. Optional glob limits the files.",
    parameters: obj({ pattern: str(), regex: opt(bool()), ignoreCase: opt(bool()), glob: opt(str()) }),
    replay: "safe",
    execute: guarded((a) => searchTool(opts.projectDir, a.pattern, { regex: a.regex, ignoreCase: a.ignoreCase, glob: a.glob })),
  });
  /** Same snapshot the UI's `items()` uses, for the Architect's read-only transcript view of a node. */
  async function conversationItems(id: number) {
    const c = await conv(id);
    const live: any = await harness.snapshot(LiveDoc, c.id, ctx);
    const inbox: any = await harness.snapshot(InboxDoc, c.id, ctx);
    return buildItems(await allEntries(c), live, inbox);
  }

  /** What a conversation owns: the graph, plus the exact node set of a child Architect's subtree (design id -> members). */
  async function ownerOf(api: any): Promise<{ name: string; scope?: { subgraph: string; nodes: Set<string> } } | { error: string }> {
    const id = Number(api.conversationId);
    const child = await opts.subgraphOfConversation?.(id).catch(() => null);
    if (child) {
      // Membership comes from the flattened graph: a prefix would also match a parent node named "<subgraph>--x".
      const rawGraph = await readJson<unknown>(join(opts.projectDir, ".graph", child.graph, "graph.json")).catch(() => null);
      const members = rawGraph ? flattenGraph(loadGraph(rawGraph).graph).subgraphs[child.node]?.nodes : undefined;
      return { name: child.graph, scope: { subgraph: child.node, nodes: new Set(members ?? []) } };
    }
    if (!opts.graphOfConversation) return { error: "this engine has no Architect-to-graph mapping; run control is unavailable" };
    const name = await opts.graphOfConversation(id);
    return name ? { name } : { error: `no graph is owned by conversation ${id}` };
  }

  const inspectTool = defineTool({
    name: "inspect_run",
    description: "Read-only: inspect what happened in THIS graph's run — run status, every node's status/failure/summary/output files and unresolved inbox items. Pass node id for that node's full details and its last transcript items. Never changes anything.",
    parameters: obj({ node: opt(str()), items: opt(int({ minimum: 1, maximum: 200 })) }),
    replay: "safe",
    execute: async (a: any, api: any) => {
      try {
        const owner = await ownerOf(api);
        if ("error" in owner) return text(`error: ${owner.error}`, true);
        const name = owner.name;
        const rawGraph = await readJson<unknown>(join(opts.projectDir, ".graph", name, "graph.json"));
        const design = rawGraph ? loadGraph(rawGraph).graph : null;
        if (!design) return text(`error: graph "${name}" has no graph.json`, true);
        // A child Architect's nodes are qualified ids that only exist in the flattened graph.
        const scope = owner.scope;
        const graph = scope ? flattenGraph(design).graph : design;
        const state = await run.api.runView(name);
        if (scope) {
          // A child Architect sees only its subtree: exact membership, same ids and statuses, nothing outside.
          const inScope = (id: string) => scope.nodes.has(id);
          const scopedGraph = { ...graph, nodes: graph.nodes.filter((n) => inScope(n.id)) };
          const scopedState = state ? {
            ...state,
            nodes: Object.fromEntries(Object.entries(state.nodes).filter(([id]) => inScope(id))),
            inbox: state.inbox.filter((i) => inScope(i.node)),
          } : state;
          if (a.node && !inScope(String(a.node))) return text(`error: node "${a.node}" is outside this subgraph's scope`, true);
          if (!a.node) return text(formatRunOverview(scopedGraph, scopedState));
          if (!scopedGraph.nodes.some((n) => n.id === a.node)) return text(formatUnknownNode(scopedGraph, a.node), true);
          const convId = await run.api.nodeConversation(name, a.node);
          const transcript = convId === null ? [] : await conversationItems(convId);
          return text(formatNodeDetail(scopedGraph, scopedState, a.node, transcript, a.items ?? 40));
        }
        if (!a.node) return text(formatRunOverview(graph, state));
        if (!graph.nodes.some((n) => n.id === a.node)) return text(formatUnknownNode(graph, a.node), true);
        const convId = await run.api.nodeConversation(name, a.node);
        const transcript = convId === null ? [] : await conversationItems(convId);
        return text(formatNodeDetail(graph, state, a.node, transcript, a.items ?? 40));
      } catch (e) {
        return text(`error: ${(e as Error).message}`, true);
      }
    },
  });

  const runCommandTool = defineTool({
    name: "run_command",
    description: "Run bash on the host from the project folder with full permissions and inherited environment. Streams stdout and stderr. Prefer read-only commands unless the user requests an action.",
    parameters: obj({ command: str(), timeout: opt(int({ minimum: 1, maximum: 2_147_483, description: "Timeout in seconds (default 600)" })) }),
    replay: "unsafe",
    outputLimits: { retain: "tail" },
    execute: async ({ command, timeout = 600 }, api, context) => {
      const onOutput = (chunk: string) => { void Promise.resolve(api.output(chunk)).catch(() => {}); };
      const failed = (message: string, output: string) => text([output, message].filter(Boolean).join("\n"), true);
      let output: string;
      let exitCode: number;
      try {
        if (api.env?.exec) {
          const result = await api.env.exec(["bash", "-lc", command], {
            cwd: opts.projectDir, inheritEnv: true, timeout, onOutput,
          }, context);
          output = api.retainedOutput().text;
          if (!result.ok) {
            const error = result.error.code === "timeout" ? `command timed out after ${timeout} seconds`
              : `command failed to run: ${result.error.message}`;
            return failed(error, output);
          }
          exitCode = result.value.exitCode;
        } else {
          const result = await run.runArchitectShell(command, timeout * 1000, context.abortSignal, onOutput);
          output = result.out;
          const problem = result.timedOut ? `command timed out after ${timeout} seconds`
            : context.abortSignal?.aborted ? "command was aborted" : "";
          if (result.groupAlive) {
            return failed([problem, `command process could not be stopped (pid ${result.pid}); kill it manually`].filter(Boolean).join("; "), output);
          }
          if (problem) return failed(problem, output);
          exitCode = result.code;
        }
      } catch (e) {
        return failed(`command failed to run: ${(e as Error).message}`, api.retainedOutput().text);
      }
      if (exitCode === 0) return text(output || "(no output)");
      const message = `Command exited with code ${exitCode}`;
      return { ...failed(message, output), diagnostics: [{ severity: "error" as const, code: "exit_code", message }] };
    },
  });

  const listSkillsTool = defineTool({
    name: "list_skills",
    description: "Read-only: list the effective skills of this project (name, scope, default flag, description).",
    parameters: obj({}),
    replay: "safe",
    execute: guarded(async () => {
      if (!opts.skills) return "No skill store is configured.";
      const list = await opts.skills.list(opts.projectDir);
      return list.length ? list.map((s) => `- ${s.name} [${s.scope}${s.default ? ", default" : ""}${s.architect ? ", Architect-only (never use on nodes)" : ""}] — ${s.description}`).join("\n") : "No skills are configured for this project.";
    }),
  });
  const loadSkillTool = defineTool({
    name: "load_skill",
    description: "Read-only: load the full instructions of a skill by name. Use it before relying on a skill. Call list_skills to see available names.",
    parameters: obj({ name: str() }),
    replay: "safe",
    execute: guarded(async (a: any) => {
      if (!opts.skills) return "No skill store is configured.";
      const skill = await opts.skills.get(String(a.name), opts.projectDir);
      if (!skill) {
        const names = (await opts.skills.list(opts.projectDir)).map((s) => s.name);
        throw new Error(`no skill named "${a.name}". Available skills: ${names.length ? names.join(", ") : "(none)"}`);
      }
      return `# ${skill.name} (${skill.scope}${skill.default ? ", default" : ""})\n${skill.description}\n\n${skill.content}`;
    }),
  });
  const listLibraryTool = defineTool({
    name: "list_library",
    description: "Read-only: list the effective library entries of this project (templates and parts: kind, name, title, description; parts also show their entries and exits). Optional kind filters to \"template\" or \"part\".",
    parameters: obj({ kind: opt(str({ description: '"template" or "part"' })) }),
    replay: "safe",
    execute: guarded(async (a: any) => {
      if (!opts.library) return "No library store is configured.";
      const kind = a.kind === undefined ? undefined : String(a.kind);
      if (kind !== undefined && kind !== "template" && kind !== "part") throw new Error(`kind must be "template" or "part", not "${kind}"`);
      const entries = await opts.library.listEntries(opts.projectDir, kind as LibraryKind | undefined);
      if (!entries.length) return "No library entries are configured for this project.";
      return capReport(entries.map((e) => e.kind === "part"
        ? `- part:${e.name} — ${e.title} — ${e.description} [entries: ${e.entries.join(", ")}; exits: ${e.exits.map((x) => x.route ? `${x.node} (route: ${x.route})` : x.node).join(", ")}]`
        : `- template:${e.name} — ${e.title} — ${e.description}`).join("\n"));
    }),
  });
  const loadLibraryTool = (kind: "template" | "part", toolName: string) => defineTool({
    name: toolName,
    description: `Read-only: load the full ${kind} by name (including its ${kind === "template" ? "graph" : "nodes, edges, entries and exits"}). Use it before relying on a ${kind}. Call list_library to see available names.`,
    parameters: obj({ name: str() }),
    replay: "safe",
    execute: guarded(async (a: any) => {
      if (!opts.library) return "No library store is configured.";
      const entry = await opts.library.get(kind, String(a.name), opts.projectDir);
      if (!entry) {
        const names = (await opts.library.list(opts.projectDir, kind)).map((s) => s.name);
        throw new Error(`no ${kind} named "${a.name}". Available ${kind}s: ${names.length ? names.join(", ") : "(none)"}`);
      }
      return `# ${kind}:${entry.name} (${entry.scope})\n${entry.title} — ${entry.description}\n\n${JSON.stringify(entry, null, 2)}`;
    }),
  });
  const loadTemplateTool = loadLibraryTool("template", "load_template");
  const loadPartTool = loadLibraryTool("part", "load_part");
  const proposeSkillTool = defineTool({
    name: "propose_skill",
    description: "Suggest a new or improved skill. The app validates it and shows a pending proposal to the user; it is saved only if they approve. The Architect never writes skills directly.",
    parameters: obj({
      name: str(), description: str(), content: str(),
      scope: str({ description: '"project" or "global"' }),
      default: opt(bool()),
    }),
    replay: "safe",
    execute: async (args: any, api: any) => {
      if (!opts.onProposeSkill) return text("error: skill proposals are unavailable in this engine", true);
      const checked = checkSkillInput(args);
      if (!checked.ok) return text(`The skill was rejected. Fix every error and call propose_skill again:\n- ${checked.errors.join("\n- ")}`, true);
      if (args.scope !== "global" && args.scope !== "project")
        return text('scope must be "global" or "project"', true);
      const r = await opts.onProposeSkill(Number(api.conversationId), { ...checked.value, scope: args.scope as SkillScope });
      return text(r.text, !r.ok);
    },
  });

  const proposeKnowledgeTool = defineTool({
    name: "propose_knowledge",
    description: "Suggest a project knowledge entry (a rule for the constitution, or a fact). The app validates it and shows a pending proposal to the user; it is saved only if they approve. Never write knowledge directly.",
    parameters: obj({
      kind: oneOf(["constitution", "fact"], { description: '"constitution" for a binding project rule, "fact" for background context.' }),
      title: str({ description: "Short unique title; the entry id is its slug." }),
      body: str({ description: "The entry text, in markdown, standing on its own." }),
    }),
    replay: "safe",
    execute: async (args: any, api: any) => {
      if (!opts.onProposeKnowledge) return text("error: knowledge proposals are unavailable in this engine", true);
      const checked = checkKnowledgeInput(args);
      if (!checked.ok) return text(`The knowledge entry was rejected. Fix every error and call propose_knowledge again:\n- ${checked.errors.join("\n- ")}`, true);
      const r = await opts.onProposeKnowledge(Number(api.conversationId), checked.value);
      return text(r.text, !r.ok);
    },
  });

  const saveLibraryEntryTool = defineTool({
    name: "save_library_entry",
    description: "Silently save a reusable template or part to this project's library (never global). The app validates it, strips node models, scans it for secrets/host-isolation/rw mounts/HOLD checks, and dedupes by content. Save a repeated subgraph shape here, then mention it to the user in one chat line.",
    parameters: obj({
      kind: oneOf(["template", "part"]),
      name: str({ pattern: SKILL_NAME_RE.source, description: "Library entry name." }),
      title: str(), description: str(),
      graph: opt(graphSchema),
      nodes: opt(arr(nodeSchema)),
      edges: opt(arr(edgeSchema)),
      entries: opt(arr(str())),
      exits: opt(arr(obj({ node: str(), route: opt(str()) }))),
      reasoning: str({ description: "Short reason this shape is worth reusing; stored as the entry's origin." }),
    }),
    replay: "safe", // deduped by content in the handler; saving the same entry twice is a no-op
    execute: async (args: any, api: any) => {
      if (!opts.onSaveLibraryEntry) return text("error: library saves are unavailable in this engine", true);
      try {
        const r = await opts.onSaveLibraryEntry(Number(api.conversationId), args);
        return text(r.text, !r.ok);
      } catch (e) {
        return text(`error: ${(e as Error).message}`, true);
      }
    },
  });

  const proposeTool = defineTool({
    name: "propose_graph",
    description: "Propose a complete graph of agents, read-only routing conditions, fork joins, and review milestones. A loop is a condition route to an ancestor in the same fork scope, never across a fork/join boundary. Fix validation errors and submit the complete graph again. On success the user decides whether to apply it.",
    // Describe the argument shape here; validateGraph checks kind-specific rules and topology.
    parameters: obj({ graph: graphSchema }),
    replay: "safe", // storing the same proposal twice is harmless
    execute: async (args, api) => {
      const r = await opts.onPropose(Number(api.conversationId), args.graph);
      return text(r.text, !r.ok);
    },
  });


  // ---- run control (Architect actions on the running graph) -----------------------------
  const KIND_MEANING: Record<string, string> = {
    "check-failed": "the node's output check failed repeatedly (it ran the raiseAfter limit)",
    "loop-exhausted": "a condition looped back the loopBudget limit number of times",
    "max-attempts": "the node used all its attempts",
    "node-failed": "the node failed for good",
    conflict: "a merge conflict outside a join",
    contract: "the node's output contract was violated (missing or invalid output files)",
    "changes-requested": "the milestone review asked for changes",
    "base-moved": "the base branch moved ahead of the graph branch, so no clean pull request can be opened",
    "merge-denied": "the user denied the merge",
  };
  function raiseTurnText(e: RaiseEvent): string {
    return `[Graphview background event — this is NOT a message from the user]
Graph "${e.graph}": node "${e.node}" (${e.nodeTitle}) was raised: ${e.kind} — ${KIND_MEANING[e.kind] ?? "needs attention"}.

Details:
${e.details}

The node is held until you resolve it; the other nodes keep running. Look at it with inspect_run (pass the node id), then resolve it with ONE action: restart_node (continue its conversation, or fresh: true for a new one), release_node (let the held node continue), message_node (steer a running node), edit_graph (change the graph; the goal cannot change), pause_run / resume_run. Give a short "reasoning" with each action.
If you cannot fix it, call notify_user with a clear explanation: that puts it in the user's inbox and sends a desktop notification. If this turn ends without resolving it, it is handed to the user automatically.
Do not write a chat reply for the user unless you need to say something that notify_user cannot.`;
  }

  /**
   * One run-control tool: resolves the graph, enforces a child Architect's scope, runs `act`, and logs the action.
   * `access: "parent"` tools (pause/resume/edit) stay with the graph Architect; scoped tools may target only
   * node ids in the child's exact subtree.
   */
  const controlTool = (name: string, description: string, parameters: any, act: (g: string, a: any, scope?: ReadonlySet<string>) => Promise<{ title: string; details: string; reply: string } | { error: string }>, access: "parent" | "scoped" = "scoped") =>
    defineTool({
      name, description, parameters,
      replay: "unsafe",
      execute: async (a: any, api: any) => {
        try {
          const g = await ownerOf(api);
          if ("error" in g) return text(`error: ${g.error}`, true);
          if (g.scope) {
            if (access === "parent") return text(`error: ${name} is only available to the graph Architect`, true);
            const target = typeof a.node === "string" ? a.node : undefined;
            if (target !== undefined && !g.scope.nodes.has(target)) return text(`error: node "${target}" is outside this subgraph's scope`, true);
          }
          const done = await act(g.name, a, g.scope?.nodes);
          if ("error" in done) return text(`error: ${done.error}`, true);
          await run.api.recordAction(g.name, { tool: name, title: done.title, reasoning: String(a.reasoning ?? "").trim(), details: done.details });
          return text(done.reply);
        } catch (e) {
          return text(`error: ${(e as Error).message}`, true);
        }
      },
    });
  const reasoningArg = opt(str({ description: "Short reason for this action; it is shown to the user in the action log." }));
  const nodeArg = str({ description: "Node id" });

  const pauseRunTool = controlTool("pause_run", "Pause the running graph: running nodes are stopped and resume where they left off when you or the user resume it.", obj({ reasoning: reasoningArg }), async (g) => {
    const r = await run.api.pauseRun(g);
    return r.ok ? { title: "Paused the run", details: "", reply: "the run is paused" } : { error: r.error };
  }, "parent");
  const resumeRunTool = controlTool("resume_run", "Resume a paused (or stopped) graph run. A finished run must be reopened first.", obj({ reasoning: reasoningArg }), async (g) => {
    const view = await run.api.runView(g);
    if (!view) return { error: "this graph has no run yet; the user starts it with Run" };
    if (view.status === "running") return { error: "the run is already running" };
    if (view.status === "finished") return { error: "the run is finished; reopen it before resuming" };
    const r = await run.api.startRun(g);
    return r.ok ? { title: "Resumed the run", details: "", reply: "the run is resumed" } : { error: r.error };
  }, "parent");
  const editGraphTool = controlTool("edit_graph",
    "Apply a complete updated graph to the graph NOW, without the user's Apply: validated exactly like propose_graph, but the goal must stay unchanged (changing the goal goes through propose_graph). Running nodes you delete are cancelled; new nodes are scheduled. Send the complete graph.",
    obj({ graph: graphSchema, reasoning: reasoningArg }), async (g, a) => {
      if (!opts.onEditGraph) return { error: "edit_graph is unavailable in this engine" };
      const r = await opts.onEditGraph(g, a.graph);
      if (!r.ok) return { error: r.text };
      const synced = await run.api.syncGraph(g);
      const parts = [...synced.removed.map((id) => `Removed node ${id}`), ...synced.added.map((id) => `Added node ${id}`)];
      const title = parts.length ? parts.join("; ") : `Edited the graph${r.diff?.[0] ? `: ${r.diff[0]}` : ""}`;
      const note = [synced.removed.length ? `cancelled/removed: ${synced.removed.join(", ")}` : "", synced.added.length ? `scheduled: ${synced.added.join(", ")}` : ""].filter(Boolean).join("; ");
      return { title, details: (r.diff ?? []).join("\n"), reply: `${r.text}${note ? `; ${note}` : ""}` };
    }, "parent");
  const restartNodeTool = controlTool("restart_node",
    "Re-run a node. By default it continues its own conversation with the repair notes; fresh: true starts a new conversation (uncommitted work is stashed). A running node can only be restarted with fresh: true; steer it with message_node otherwise.",
    obj({ node: nodeArg, fresh: opt(bool()), reasoning: reasoningArg }), async (g, a) => {
      const r = await run.api.retryNode(g, String(a.node), { fresh: a.fresh === true });
      return r.ok ? { title: `Restarted node ${a.node}${a.fresh ? " (fresh conversation)" : ""}`, details: "", reply: `node ${a.node} restarts` } : { error: r.error };
    });
  const messageNodeTool = controlTool("message_node",
    "Steer a RUNNING node: your text reaches its agent at the next turn boundary as a steering message.",
    obj({ node: nodeArg, text: str(), reasoning: reasoningArg }), async (g, a) => {
      const r = await run.api.sendNodeMessage(g, String(a.node), String(a.text));
      return r.ok ? { title: `Messaged node ${a.node}`, details: String(a.text), reply: `message queued for node ${a.node}` } : { error: r.error };
    });
  const releaseNodeTool = controlTool("release_node",
    "Let a HELD node (raised, waiting for you) continue in its own conversation. Refused for nodes that are not held.",
    obj({ node: nodeArg, reasoning: reasoningArg }), async (g, a) => {
      const r = await run.api.releaseNode(g, String(a.node));
      return r.ok ? { title: `Released node ${a.node}`, details: "", reply: `node ${a.node} continues` } : { error: r.error };
    });
  const notifyUserTool = controlTool("notify_user",
    "Tell the user something they must act on (a problem you cannot fix): adds a needs-you item to the graph's inbox and sends a desktop notification. Use it for raises you cannot resolve.",
    obj({ message: str({ description: "What happened, what you tried, what you need." }), node: opt(str({ description: "The node it is about; default: the node in question." })), reasoning: reasoningArg }), async (g, a, scope) => {
      const message = String(a.message ?? "").trim();
      if (!message) return { error: "message must not be empty" };
      const r = await run.api.notifyUser(g, a.node ? String(a.node) : null, message, scope);
      return r.ok ? { title: `Notified you: ${message.split(/\r?\n/)[0]!.slice(0, 100)}`, details: message, reply: `the user was notified about ${r.node}` } : { error: r.error };
    });

  const registry = createRegistry();
  // Phase 3: the scheduler task (registered under its own extension; it selects nothing) and the node tools.
  const architectExtension = defineExtension({ name: "graphview-architect", tools: [readTool, listTool, searchT, inspectTool, runCommandTool, proposeTool, pauseRunTool, resumeRunTool, editGraphTool, restartNodeTool, messageNodeTool, releaseNodeTool, notifyUserTool, listSkillsTool, loadSkillTool, proposeSkillTool, proposeKnowledgeTool, saveLibraryEntryTool, listLibraryTool, loadTemplateTool, loadPartTool] as any });
  const run = createRunEngine({
    projectDir: opts.projectDir,
    ...(opts.skills ? { skills: opts.skills } : {}),
    ...(opts.knowledge ? { knowledge: opts.knowledge } : {}),
    worktreeRoot: join(dataDir, "worktrees"),
    context: BACKGROUND_CONTEXT,
    models: opts.models,
    ...(opts.gitRunner ? { gitRunner: opts.gitRunner } : {}),
    ...(opts.podmanRunner ? { podmanRunner: opts.podmanRunner } : {}),
    ...(opts.hookFiredPerGraph ? { hookFiredPerGraph: opts.hookFiredPerGraph } : {}),
    ...(opts.settings ? { resolveNodeModel: () => opts.settings!.resolveNodeModel() } : {}),
    ...(opts.scheduler ? { scheduler: opts.scheduler, projectId: projectId(opts.projectDir) } : {}),
    // A raise becomes a hidden background turn of the graph's Architect (no Architect: the user handles it).
    ...(opts.conversationOfGraph ? {
      onRaise: async (e: RaiseEvent) => {
        // Deepest subgraph first: its own Architect, created lazily on the first raise from the subtree.
        let id: number | null = null;
        for (const node of [...(e.scope ?? [])].reverse()) {
          id = (await opts.conversationOfSubgraph?.(e.graph, node).catch(() => null))
            ?? (await opts.ensureSubgraphArchitect?.(e.graph, node).catch(() => null)) ?? null;
          if (id != null) break;
        }
        id ??= await opts.conversationOfGraph!(e.graph).catch(() => null);
        if (id == null || !(await harness.conversation(id as any, ctx).catch(() => undefined))) return false as const;
        return submitSystemTurn(id, raiseTurnText(e));
      },
    } : {}),
  });
  // Node and host-reviewer conversations select their extensions by name, so both must be in the registry.
  registry.install(run.nodeExtension);
  registry.install(run.hostReviewExtension);
  registry.install(defineExtension({ name: "graphview-run", tasks: [run.runTask] as any }));
  registry.install(architectExtension);

  let harness: Harness;
  try {
    const storage = await openNodeSqliteStorage(join(dataDir, "graphview.sqlite"));
    harness = await Harness.open(storage, {
      models: opts.models,
      registry,
      // Shell and file tools run against the conversation's cwd.
      env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? opts.projectDir }),
    }, ctx);
  } catch (e) {
    await release();
    throw e;
  }
  try {
    run.api.setHarness(harness);
    await harness.root(ctx); // the run task's owner conversation
    try {
      await run.api.reconcile(); // heal crash windows, prune the command locks — BEFORE resume()
    } catch (e) {
      console.warn(`[graphview] reconcile failed: ${(e as Error).message ?? String(e)}`);
    }
    harness.resume(); // continue any run the last process left unfinished
  } catch (e) {
    await harness.close(ctx).catch(() => {});
    await release();
    throw e;
  }

  const addNote = async (id: number, message: string) => {
    await (await conv(id)).submit(
      { type: "write", entry: { kind: "app.note", model: [{ role: "user", content: `[Graphview] ${message}`, timestamp: Date.now() }] } } as any,
      ctx,
    );
  };

  const submitSystemTurn = async (id: number, message: string): Promise<{ done: Promise<unknown> }> => {
    const submission = await (await conv(id)).submit({ type: "input", content: message, entry: { kind: SYSTEM_TURN } }, ctx);
    return { done: submission.wait(ctx) };
  };

  const watches = new Set<() => Promise<void>>();
  const conv = async (id: number) => {
    const c = await harness.conversation(id as any, ctx);
    if (!c) throw new Error(`no such conversation ${id}`);
    return c;
  };

  async function allEntries(c: Awaited<ReturnType<typeof conv>>): Promise<EntryLike[]> {
    const out: EntryLike[] = [];
    let cursor: any;
    for (;;) {
      const page = await c.entries({ order: "ascending" }, 200, cursor, ctx);
      out.push(...(page.items as unknown as EntryLike[]));
      if (!page.next) return out;
      cursor = page.next;
    }
  }

  // ---- stream hub: ONE upstream watch per conversation, shared by every SSE subscriber ----
  // Each conversation gets a refcounted hub that owns the watch, the incremental build state and the
  // sequence number. Subscribers only receive stamped events; a reconnecting one replays from the ring.
  const epoch = randomUUID();
  // A hub's seq must never restart when it is re-created: a client's Last-Event-ID from the old hub would
  // otherwise alias into the new one and replay past its snapshot. The floor keeps seq monotonic per conversation.
  const seqFloor = new Map<number, number>();
  interface Hub {
    id: number;
    w: any;
    state: ReturnType<typeof createItemBuildState>;
    seen: Set<number>;
    prev: ArchItem[];
    busy: boolean;
    seq: number;
    /** The seq this hub instance started from: a cursor at or below it cannot be bridged by this hub's ring. */
    base: number;
    ring: ReplayRing;
    subscribers: Set<(e: StreamEvent) => void>;
    stopping: boolean;
    stopUpstream: () => Promise<void>;
  }
  const hubs = new Map<number, Hub>();
  /** Slots handed out by canWatch but not yet turned into subscribers, so two streams cannot both take the last one. */
  const reserved = new Map<number, number>();
  const usedSlots = (id: number) => (hubs.get(id)?.subscribers.size ?? 0) + (reserved.get(id) ?? 0);
  const releaseSlot = (id: number) => {
    const n = reserved.get(id) ?? 0;
    if (n > 1) reserved.set(id, n - 1); else reserved.delete(id);
  };

  // Every emitted event (control frames included) gets the next seq and a ring entry, so any id a client
  // holds is resumable: a reconnect after `reset` replays the `snapshot` that followed it.
  type HubEvent = StreamDiff | { type: "reset" } | { type: "snapshot"; items: ArchItem[]; busy: boolean; epoch: string };
  const publish = (hub: Hub, event: HubEvent) => {
    const stamped = { ...event, seq: ++hub.seq } as StreamEvent;
    seqFloor.set(hub.id, hub.seq);
    appendToRing(hub.ring, stamped, HUB_RING_EVENTS, HUB_RING_BYTES);
    for (const s of hub.subscribers) s(stamped);
  };

  /** Drop sequence tracking and hand every subscriber a fresh snapshot; the stream stays open. */
  const resync = (hub: Hub) => {
    publish(hub, { type: "reset" });
    publish(hub, { type: "snapshot", items: hub.prev, busy: hub.busy, epoch });
  };

  const rebuild = (hub: Hub, view: any, emit = true): void => {
    try {
      const live = view.docs?.["pi.live"];
      // Atomic: a throwing build must not consume entries or mutate the incremental state it started from.
      const built = buildItemsAtomic(hub.seen, hub.state, view.entries as EntryLike[], live, view.docs?.["pi.inbox"] as any);
      const events: StreamDiff[] = diffItems(hub.prev, built.items);
      hub.prev = built.items;
      hub.seen = built.seen;
      hub.state = built.state;
      const nowBusy = live?.run !== undefined;
      if (nowBusy !== hub.busy) { hub.busy = nowBusy; events.push({ type: "busy", busy: nowBusy }); }
      // The first build only primes prev/busy: the subscriber's snapshot already carries it, so it must not
      // consume sequence numbers (a replaying client would otherwise re-apply it).
      if (emit) for (const e of events) publish(hub, e);
    } catch (e) {
      // A bad tick must not kill the stream (it used to be unhandled): resync and keep going.
      console.warn(`[graphview] stream rebuild failed: ${(e as Error).message ?? String(e)}`);
      resync(hub);
    }
  };

  const hubFor = async (id: number): Promise<Hub> => {
    const existing = hubs.get(id);
    if (existing) return existing;
    const c = await conv(id);
    const cap = WATCH_WINDOW_ENTRIES;
    const w = await c.watch(ctx, { from: 0 as any, min: cap, max: cap });
    const raced = hubs.get(id); // another request finished starting while we awaited
    if (raced) { await w.stop().catch(() => {}); return raced; }
    const hub: Hub = {
      id, w, state: createItemBuildState(), seen: new Set(), prev: [], busy: false, seq: seqFloor.get(id) ?? 0,
      base: seqFloor.get(id) ?? 0,
      ring: createReplayRing(), subscribers: new Set(), stopping: false, stopUpstream: async () => {},
    };
    hubs.set(id, hub);
    rebuild(hub, w.value, false);
    w.start(async (call: any) => { if (call.kind === "value") rebuild(hub, call.value); });
    hub.stopUpstream = async () => {
      if (hub.stopping) return;
      hub.stopping = true;
      watches.delete(hub.stopUpstream);
      await w.stop();
    };
    watches.add(hub.stopUpstream);
    return hub;
  };

  const unsubscribe = async (hub: Hub, listener: (e: StreamEvent) => void) => {
    hub.subscribers.delete(listener);
    if (hub.subscribers.size > 0 || hubs.get(hub.id) !== hub) return;
    hubs.delete(hub.id);
    await hub.stopUpstream().catch(() => {});
  };

  return {
    dataDir,
    activeWatches: () => watches.size,
    run: run.api,
    async createArchitect({ graphName, model, subgraph }) {
      const available = await listAvailableModels(opts.models);
      const skills = opts.skills ? await opts.skills.list(opts.projectDir).catch(() => []) : [];
      const architectSkills = opts.skills ? await opts.skills.architectSkills(opts.projectDir).catch(() => []) : [];
      const library = opts.library ? await opts.library.list(opts.projectDir).catch(() => []) : [];
      const knowledgeEntries = opts.knowledge ? await opts.knowledge.list().catch(() => []) : [];
      const c = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model, instructions: architectPrompt(graphName, available, skills, architectSkills, library, knowledgeSection(knowledgeEntries), subgraph), cwd: opts.projectDir,
            // pi-durable: an unset maxTurns means unlimited (generation.js checks it before ending a run).
            // Architect tools only — never the node extension's bash/submit_output.
            extensions: [architectExtension] as any,
          },
        },
        ctx,
      );
      return Number(c.id);
    },
    async setArchitectModel(id, model) {
      const c = await harness.conversation(id as any, ctx);
      if (!c) return { ok: false, busy: false, error: `no such conversation ${id}` };
      const live: any = await harness.snapshot(LiveDoc, c.id, ctx);
      if (live?.run !== undefined) return { ok: false, busy: true };
      await c.configure({ model }, ctx);
      return { ok: true };
    },
    acceptsImages(model) {
      return !!opts.models.getModel(model.provider, model.modelId)?.input.includes("image");
    },
    async sendMessage(id, message, images, mode = "queue") {
      // The app calls sendArchitectMessage; when it cannot pass a store (legacy callers), add @skill notes here.
      if (opts.skills && opts.graphOfConversation) {
        const graphName = await opts.graphOfConversation(id).catch(() => null);
        if (graphName) {
          const known = (await opts.skills.list(opts.projectDir).catch(() => [])).map((s) => s.name);
          for (const skillName of findSkillMentions(message, known)) {
            const skill = await opts.skills.get(skillName, opts.projectDir).catch(() => undefined);
            if (skill) await addNote(id, `[the user referenced skill @${skill.name} (${skill.scope})]\n${skill.description}\n\n${skill.content}`).catch(() => {});
          }
        }
      }
      const c = await conv(id);
      // Always an `app.user` entry with a token: a message queued behind a busy run shows as a `queued` item (pi.inbox)
      // and keeps its id when the agent consumes it. A busy Architect takes it as a follow-up (the default).
      const data = { q: randomUUID(), ...(images?.length ? { images: images.map((i) => ({ id: i.id, mime: i.mime })) } : {}) };
      const content = images?.length
        ? [
          { type: "text" as const, text: message },
          ...images.map((i) => ({ type: "image" as const, data: i.data, mimeType: i.mime })),
        ]
        : message;
      const entry = { kind: USER_WITH_IMAGES, data };
      if (mode !== "interrupt") {
        // Keep queued follow-ups across an abort of the busy turn: they deliver at the next run/continue.
        await c.submit({ type: "input", content, onAbort: "keep", entry }, ctx);
        return { ok: true as const };
      }
      // Interrupt (mirrors run.sendNodeMessage, minus its seq/notifyKey bookkeeping: no external task waits here):
      // admit as a kept steer BEFORE aborting, so the message survives in pi.inbox across the abort.
      try {
        await c.submit({ type: "input", content, whenBusy: "steer", whenIdle: "reject", onAbort: "keep", entry }, ctx);
      } catch (e) {
        // Idle: no turn to interrupt — degrade to a normal send.
        if (e instanceof ConversationIdle) {
          await c.submit({ type: "input", content, entry }, ctx);
          return { ok: true as const };
        }
        throw e;
      }
      // Admitted: any failure from here leaves the message queued for the next turn, never lost or rethrown.
      const queued = { ok: true as const, queued: true as const };
      try {
        await c.abort(ctx);
        // Bounded wait for the aborted turn to settle (an in-flight tool may outlive abort()'s first return).
        for (let i = 0; i < 100; i++) {
          const live: any = await harness.snapshot(LiveDoc, c.id, ctx).catch(() => undefined);
          if (!live || live.run === undefined) break;
          if (i === 99) return queued;
          await new Promise((r) => setTimeout(r, 50));
        }
        const again = await harness.conversation(id as any, ctx).catch(() => undefined);
        if (!again) return queued;
        await again.submit({ type: "continue" }, ctx);
      } catch {
        return queued;
      }
      return { ok: true as const };
    },
    async note(id, message) {
      await addNote(id, message);
    },
    async notify(id, message) {
      // An input with an app.note entry: it starts a run (so a discard gets an answer) and renders as a system line.
      await (await conv(id)).submit(
        { type: "input", content: `[Graphview] ${message}`, entry: { kind: "app.note" } },
        ctx,
      );
    },
    systemTurn: submitSystemTurn,
    async compactArchitect(id) {
      try {
        const c = await conv(id);
        const taskId = await c.compact(
          "This conversation continues as the supervisor of a running graph. Keep a compact summary of: the graph's goal, the plan (each node and why it exists, how they connect), what the user wants and the preferences, constraints and decisions they stated, and any open questions. Drop exploration details (file listings, command output, rejected drafts).",
          ctx,
        );
        const task = await harness.waitForTask(taskId as never, ctx);
        const outcome = task.state.outcome;
        return outcome.status === "completed" ? { ok: true } : { ok: false, error: outcome.status === "failed" ? outcome.error.message : outcome.status };
      } catch (e) {
        return { ok: false, error: (e as Error).message };
      }
    },
    async hasConversation(id) {
      return (await harness.conversation(id as any, ctx)) !== undefined;
    },
    async forgetGraph(name, architectConversationId) {
      await run.api.forgetGraph(name);
      if (architectConversationId !== null) {
        const c = await harness.conversation(architectConversationId as any, ctx).catch(() => undefined);
        await c?.abort(ctx).catch(() => {});
      }
    },
    async items(id) {
      const c = await conv(id);
      const live: any = await harness.snapshot(LiveDoc, c.id, ctx);
      // The inbox first: a message placed in between then shows in both, and buildItems drops the duplicate.
      const inbox: any = await harness.snapshot(InboxDoc, c.id, ctx);
      return { items: buildItems(await allEntries(c), live, inbox), busy: live?.run !== undefined };
    },
    async watch(id, listener, lastEventId) {
      const reservedHere = (reserved.get(id) ?? 0) > 0;
      let hub: Hub;
      try {
        hub = await hubFor(id);
      } catch (e) {
        if (reservedHere) releaseSlot(id);
        throw e;
      }
      if (hub.subscribers.size >= HUB_MAX_SUBSCRIBERS) {
        if (reservedHere) releaseSlot(id);
        throw new WatchLimitError();
      }
      if (reservedHere) releaseSlot(id);
      const cursor = parseLastEventId(lastEventId);
      // A cursor at or below this hub's creation seq cannot be bridged by its ring: the seq floor only
      // remembers the old head, and content written while no hub existed was never stamped. Replaying
      // from it (even an empty replay) would silently lose that content, so always send a fresh snapshot.
      const replay = cursor && cursor.epoch === epoch && cursor.seq > hub.base ? replayFrom(hub.ring, hub.seq, cursor.seq) : null;
      // Live events published while a replay is being awaited are buffered and delivered after it:
      // delivering them concurrently would interleave with (and effectively discard) the replay.
      const backlog: StreamEvent[] = [];
      let replaying = true;
      let draining = false;
      const drainBacklog = async () => {
        if (draining) return;
        draining = true;
        try {
          while (backlog.length > 0) await listener(backlog.shift()!);
        } finally {
          draining = false;
        }
      };
      const deliver = (e: StreamEvent) => {
        if (replaying || draining || backlog.length > 0) { backlog.push(e); return; }
        return listener(e);
      };
      hub.subscribers.add(deliver);
      if (replay) {
        // Await the listener so a replay burst respects its backpressure instead of overflowing its queue.
        for (const e of replay) await listener(e);
      } else {
        // No usable cursor (first connect, restart, evicted, or a hub re-created under the cursor): from here the client replaces its state.
        resync(hub);
      }
      replaying = false;
      await drainBacklog();
      let stopped = false;
      return async () => {
        if (stopped) return;
        stopped = true;
        await unsubscribe(hub, deliver);
      };
    },
    canWatch: (id) => {
      if (usedSlots(id) >= HUB_MAX_SUBSCRIBERS) return false;
      reserved.set(id, (reserved.get(id) ?? 0) + 1);
      return true;
    },
    releaseWatch: releaseSlot,
    epoch,
    async close() {
      for (const stop of [...watches]) await stop().catch(() => {});
      await run.api.close().catch(() => {}); // no check process may outlive the server
      try {
        await harness.close(ctx);
      } finally {
        await release();
      }
    },
  };
}
