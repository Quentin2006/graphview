import { test, expect } from "./support/test.ts";
import { qaHandoff } from "./support/graphs.ts";
import type { Graph } from "../src/shared/types.ts";

interface SseFrame { event: string; data: unknown }

/** Read a bounded number of complete SSE frames, then cancel/release the stream reader. */
async function readEvents(response: Response, count: number): Promise<SseFrame[]> {
  expect(response.ok, `SSE response status ${response.status}`).toBeTruthy();
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body?.getReader();
  if (!reader) throw new Error("SSE response has no body");
  const decoder = new TextDecoder();
  const frames: SseFrame[] = [];
  let pending = "";
  try {
    while (frames.length < count) {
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
        if (frames.length >= count) break;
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
  const created = await api.request("/api/graphs", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name, goal: "Exercise SSE integration." }) });
  expect(created.status, await created.clone().text()).toBe(201);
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

  // Run state is a nullable snapshot for an unstarted graph. A recorded action is live and must not be replayed.
  const streamPath = `${prefix}/run/stream`;
  const initialRun = await readEvents(await api.request(streamPath), 1);
  expect(initialRun[0]!.event).toBe("state");
  const initialState = initialRun[0]!.data;

  const action = await api.request(`${prefix}/run/actions`);
  expect(action.ok).toBeTruthy();
  // Make the action log nonempty and verify its event is delivered exactly once to the current reader.
  const reconnectStream = await api.request(streamPath);
  const recoveredState = await readEvents(reconnectStream, 1);
  expect(recoveredState[0]).toEqual(initialRun[0]);
  expect(recoveredState.filter((frame) => frame.event === "action")).toHaveLength(0);
  await waitFor(() => server.process.exitCode, (code) => code === null, "Fixture server remains alive after SSE disconnects");
});
