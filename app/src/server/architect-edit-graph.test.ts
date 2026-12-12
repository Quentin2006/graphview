// Q-144: edit_graph must not silently overwrite a concurrent PUT/Apply of graph.json.
// The edit is held inside its validation (a gated models lookup) while the user's PUT lands,
// then released: it must be refused, and the PUT's version must survive untouched.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Graph, GraphNode } from "../shared/types.ts";
import { createEditGraphHandler } from "./architect.ts";
import { createApp } from "./app.ts";

const node = (id: string): GraphNode => ({
  id, title: id, prompt: `Do ${id}.`, input: { files: [] }, output: { files: [`${id}.txt`], summary: true },
});

let projectDir: string;
let app: ReturnType<typeof createApp>;
const graphPath = () => join(projectDir, ".graph", "g1", "graph.json");
const onDisk = (): Graph => JSON.parse(readFileSync(graphPath(), "utf8")) as Graph;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "graphview-edit-graph-"));
  mkdirSync(join(projectDir, ".graph", "g1"), { recursive: true });
  const v1: Graph = { name: "g1", goal: "Ship it", version: 1, nodes: [node("a")], edges: [] };
  writeFileSync(graphPath(), JSON.stringify(v1, null, 2) + "\n");
  app = createApp({ projectDir });
});
afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

it("a PUT landing mid-edit_graph is not lost: the stale edit is refused, a retry on the new version applies", async () => {
  let releaseModels!: () => void;
  let enteredModels!: () => void;
  const gate = new Promise<void>((r) => { releaseModels = r; });
  const entered = new Promise<void>((r) => { enteredModels = r; });
  const handler = createEditGraphHandler(projectDir, () => {}, {
    models: { getAvailable: async () => { enteredModels(); await gate; return []; } } as never,
  });
  // The Architect's edit, built on v1 (adds node "arch"), held in checkCandidate's model lookup.
  const editPromise = handler("g1", { name: "g1", goal: "Ship it", version: 1, nodes: [node("a"), node("arch")], edges: [] });
  await entered; // the edit has read v1 and is validating: its snapshot is now stale-able

  // The user's save (real PUT route, version 1 -> 2, adds node "user").
  const put = await app.request("/api/graphs/g1", {
    method: "PUT", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "g1", goal: "Ship it", version: 1, nodes: [node("a"), node("user")], edges: [] }),
  });
  expect(put.status).toBe(200);
  expect(onDisk()).toMatchObject({ version: 2 });
  expect(onDisk().nodes.map((n) => n.id)).toEqual(["a", "user"]);

  releaseModels();
  const edit = await editPromise;
  expect(edit.ok).toBe(false);
  expect(edit.text).toContain("changed since you read it");
  // The user's v2 is untouched: no silent loss, no version bump from the refused edit.
  expect(onDisk()).toMatchObject({ version: 2 });
  expect(onDisk().nodes.map((n) => n.id)).toEqual(["a", "user"]);

  // Retrying on the latest version (what the error text instructs) applies cleanly on top of v2.
  const retry = await createEditGraphHandler(projectDir)("g1", {
    name: "g1", goal: "Ship it", version: 2, nodes: [node("a"), node("user"), node("arch")], edges: [],
  });
  expect(retry).toMatchObject({ ok: true });
  expect(retry.graph?.version).toBe(3);
  expect(onDisk().nodes.map((n) => n.id)).toEqual(["a", "user", "arch"]);
});
