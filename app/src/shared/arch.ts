// The flat items the Architect panel shows, produced by the engine and streamed over SSE.
export type ArchItem =
  | { id: string; kind: "user"; text: string }
  | { id: string; kind: "ai"; text: string }
  | { id: string; kind: "tool"; name: string; summary: string; status: "running" | "done" | "error"; result?: string }
  | { id: string; kind: "sys"; text: string };

export type StreamEvent =
  | { type: "snapshot"; items: ArchItem[]; busy: boolean }
  | { type: "item"; item: ArchItem }
  | { type: "delta"; id: string; text: string }
  | { type: "remove"; id: string }
  | { type: "busy"; busy: boolean };
