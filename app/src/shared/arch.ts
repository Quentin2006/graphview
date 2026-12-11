// The flat items the Architect panel shows, produced by the engine and streamed over SSE.
/** What a tool call did, for the chat's tree view. Lines are prefixed "+", "-" or " " (context, 2 lines; " …" marks skipped lines). */
export interface ArchDiff { path: string; added: number; removed: number; lines: string[]; truncated?: boolean }

export type ToolKind = "shell" | "edit" | "write" | "read" | "search" | "list" | "propose" | "ask" | "submit" | "other";

export type ArchItem =
  // `images`: screenshots the user attached; the browser renders thumbnails from GET <project>/uploads/<id>. No base64 here.
  // `queued`: submitted while the agent was busy and not yet consumed; the same item (same id) turns normal once it is.
  | { id: string; kind: "user"; text: string; images?: Array<{ id: string; mime: string }>; queued?: boolean }
  | { id: string; kind: "ai"; text: string }
  // The model's thinking (<= 2000 chars; empty when the provider hides it). `durationMs` only when it can be derived.
  | { id: string; kind: "reasoning"; text: string; durationMs?: number; status: "running" | "done" }
  | {
    id: string; kind: "tool"; name: string; summary: string; status: "running" | "done" | "error"; result?: string;
    tool: ToolKind;
    /** bash: the command line. */
    command?: string;
    /** read / edit / write: the file. */
    path?: string;
    /** The tool's text output, <= 6000 chars (shell: the TAIL). Never contains image data. */
    output?: string;
    /** shell: the exit code (0 on success, from the diagnostics on failure). */
    exitCode?: number;
    durationMs?: number;
    /** edit / write: what changed, <= 400 lines. */
    diff?: ArchDiff;
  }
  | { id: string; kind: "sys"; text: string };

/** A transcript change, before the stream hub stamps it with a sequence number. */
export type StreamDiff =
  | { type: "item"; item: ArchItem }
  | { type: "delta"; id: string; text: string }
  | { type: "remove"; id: string }
  | { type: "busy"; busy: boolean };

/**
 * One SSE frame. `seq` is per-conversation and strictly increasing: the SSE `id` is `<epoch>:<seq>`, so a
 * reconnecting client resumes after the last event it applied. `epoch` changes when the server restarts.
 * `reset` says the sequence was lost: the client must expect a `snapshot` (which replaces its state).
 * `fromSeq` is set when the sender coalesced several frames into one: it is the first seq the payload
 * represents (its `seq` is the last), so the client can accept it as a contiguous range, not a hole.
 */
export type StreamEvent =
  | { type: "snapshot"; items: ArchItem[]; busy: boolean; epoch: string; seq: number }
  | { type: "reset"; seq: number }
  | (StreamDiff & { seq: number; fromSeq?: number });
