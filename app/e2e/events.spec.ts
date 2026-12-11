import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";
import type { Graph } from "../src/shared/types.ts";

interface SseFrame { event: string; data: unknown }

/** Read complete SSE frames until `count` is reached or `until` accepts them, then cancel/release the reader. */
async function readEvents(response: Response, count: number, until?: (frames: SseFrame[]) => boolean): Promise<SseFrame[]> {
  expect(response.ok, `SSE response status ${response.status}`).toBeTruthy();
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("SSE response has no body");
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let pending = "";
  try {
    while (frames.length < count && !until?.(frames)) {
      const { value, done } = await reader.read();
      if (done) break;
      pending += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = pending.indexOf("\n\n")) !== -1) {
        const block = pending.slice(0, boundary).replace(/\r/g, "");
        pending = pending.slice(boundary + 2);
        let event = "message";
        const data: string[] = [];
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        }
        if (data.length) frames.push({ event, data: JSON.parse(data.join("\n")) as unknown });
        if (frames.length >= count || until?.(frames)) break;
      }
    }
    return frames;
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

test("bounded graph and transcript SSE snapshots, updates, and reconnect without duplicates", async ({ server, api, createGraph, waitFor }) => {
  const name = "events-live";
  await createGraph(qaHandoff, name);
  const project = (await api.json<Array<{ id: string }>>("/api/projects"))[0]!;
  const prefix = `/api/projects/${project.id}/graphs/${encodeURIComponent(name)}`;

  const missing = await api.request(`${prefix}/nodes/not-a-node/stream`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ errors: ["this node has no session yet"] });

  const transcriptPath = `${prefix}/architect/stream`;
  const transcriptStream = await api.request(transcriptPath);
  const send = await api.request(`${prefix}/architect/messages`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "Summarize the current graph in one sentence." }),
  });
  expect(send.ok, await send.clone().text()).toBeTruthy();
  const initialTranscriptFrames = await readEvents(transcriptStream, 1);
  expect(initialTranscriptFrames[0]!.event).toBe("snapshot");
  const baselineIds = ((initialTranscriptFrames[0]!.data as { items: Array<{ id: string }> }).items).map((item) => item.id);
  const updated = await waitFor(async () => {
    const frames = await readEvents(await api.request(transcriptPath), 1);
    return frames[0]!.data as { items: Array<{ id: string }> };
  }, (state) => state.items.some((item) => !baselineIds.includes(item.id)), "Transcript update appears in reconnect snapshot");
  expect(new Set(updated.items.map((item) => item.id)).size).toBe(updated.items.length);

  const graph = await api.json<{ graph: Graph }>(prefix);
  const edited: Graph = { ...graph.graph, goal: `${graph.graph.goal} (SSE updated)` };
  const put = await api.request(prefix, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(edited) });
  expect(put.ok, await put.clone().text()).toBeTruthy();

  // Run state is a nullable snapshot for an unstarted graph.
  const streamPath = `${prefix}/run/stream`;
  const initialRun = await readEvents(await api.request(streamPath), 1);
  expect(initialRun[0]).toEqual({ event: "state", data: null });

  // A recorded action is a live event, delivered exactly once to an open stream: pause and resume
  // the started run through the Architect and read until both action frames have arrived.
  const start = await api.request(`/api/graphs/${encodeURIComponent(name)}/run`, { method: "POST" });
  expect(start.ok, await start.clone().text()).toBeTruthy();
  const runStream = await api.request(streamPath);
  for (const text of ["Please explain the current graph", "Resume the run now; keep the current goal and node intact."]) {
    const sent = await api.request(`${prefix}/architect/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
    });
    expect(sent.ok, await sent.clone().text()).toBeTruthy();
  }
  const actions = (frames: SseFrame[]) => frames.filter((frame) => frame.event === "action");
  const live = actions(await readEvents(runStream, 30, (frames) => actions(frames).length >= 2));
  expect(live.map((frame) => (frame.data as { tool: string }).tool)).toEqual(["pause_run", "resume_run"]);

  // A reconnect replays the state snapshot, whose action log carries them, but never the action events.
  const recovered = await readEvents(await api.request(streamPath), 1);
  expect(recovered[0]!.event).toBe("state");
  expect((recovered[0]!.data as { actions: Array<{ id: string }> }).actions.map((a) => a.id)).toEqual(live.map((frame) => (frame.data as { id: string }).id));
  await waitFor(() => server.process.exitCode, (code) => code === null, "Fixture server remains alive after SSE disconnects");
});
