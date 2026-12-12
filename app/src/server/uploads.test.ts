// Image support: uploads, sending screenshots to the Architect, the Architect's read tool on images, reference
// screenshots that travel with the graph (.graph/<graph>/refs/), and the ModelOption/endpoint `images` flag.
import { runSettings } from "./engine/settings.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "./testing/tmp.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createApp } from "./app.ts";
import { applyProposal, createProposeHandler, readArchitect } from "./architect.ts";
import { createEngine, type Engine } from "./engine/engine.ts";
import { ConfineError, readFileOrImage, readImageTool } from "./engine/confined.ts";
import { buildItems } from "./engine/items.ts";
import { createHash } from "node:crypto";
import { projectDataDir, projectId } from "./engine/paths.ts";
import { architectPrompt } from "./engine/prompt.ts";
import { checkEndpointModels, endpointModels } from "./engine/providers.ts";
import { nodePrompt } from "./engine/run.ts";
import { loadAsBase64, readUpload, saveUpload, sniffImage, uploadsDir } from "./uploads.ts";
import { validGraph } from "./testing/faux.ts";

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PNG_B64 = PNG.toString("base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), Buffer.from("JFIF\0rest-of-jpeg")]);
const GIF = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00", "binary");
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([4, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const JSON_HEADERS = { "content-type": "application/json" };

// Lets a test make every FileHandle.read return at most `short` bytes, to exercise short reads.
const readState = vi.hoisted(() => ({ short: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const orig = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...orig,
    open: (async (...args: Parameters<typeof orig.open>) => {
      const fh = await orig.open(...args);
      if (readState.short > 0) {
        const realRead = fh.read.bind(fh);
        fh.read = ((buf: Buffer, off: number, len: number, pos: number) =>
          realRead(buf, off, Math.min(len, readState.short), pos)) as typeof fh.read;
      }
      return fh;
    }) as typeof orig.open,
  };
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(what: string, fn: () => Promise<T | undefined | null | false> | T | undefined | null | false, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v as T;
    if (Date.now() > end) throw new Error(`timeout: ${what}`);
    await sleep(25);
  }
}

let dir: string;
let dataDir: string;
let engine: Engine | undefined;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "graphview-uploads-"));
  mkdirSync(join(dir, ".graph"), { recursive: true });
  dataDir = mkdtempSync(join(tmpdir(), "graphview-uploads-data-"));
  process.env.GRAPHVIEW_DATA_DIR = dataDir;
});
afterEach(async () => {
  await engine?.close();
  engine = undefined;
  delete process.env.GRAPHVIEW_DATA_DIR;
});

// ---------------------------------------------------------------------------- uploads.ts

describe("saveUpload / readUpload", () => {
  it("sniffs png, jpeg, webp and gif by magic bytes", () => {
    expect(sniffImage(PNG)).toBe("image/png");
    expect(sniffImage(JPEG)).toBe("image/jpeg");
    expect(sniffImage(WEBP)).toBe("image/webp");
    expect(sniffImage(GIF)).toBe("image/gif");
    expect(sniffImage(Buffer.from("GIF90a....."))).toBeNull();
    expect(sniffImage(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>"))).toBeNull();
  });

  it("stores outside the repo with owner-only modes and round-trips", async () => {
    const saved = await saveUpload(dir, PNG, "image/png");
    expect(saved).toMatchObject({ mime: "image/png", bytes: PNG.length });
    expect(saved.id).toMatch(/^[0-9a-f-]{36}$/);
    const folder = uploadsDir(dir);
    expect(folder.startsWith(dataDir)).toBe(true);
    expect(folder.startsWith(dir)).toBe(false);
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    const file = join(folder, `${saved.id}.png`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const back = await readUpload(dir, saved.id);
    expect(back?.mime).toBe("image/png");
    expect(Buffer.from(back!.bytes).equals(PNG)).toBe(true);
    expect(back!.path).toBe(file);
    expect(readdirSync(folder).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("rejects a text file renamed .png, and an empty body", async () => {
    await expect(saveUpload(dir, Buffer.from("just some text, not a png"), "image/png")).rejects.toMatchObject({ status: 415 });
    await expect(saveUpload(dir, Buffer.from("<html></html>"), "image/png")).rejects.toMatchObject({ status: 415 });
    await expect(saveUpload(dir, new Uint8Array(0), "image/png")).rejects.toMatchObject({ status: 400 });
  });

  it("ignores a declared type that disagrees with the bytes", async () => {
    expect((await saveUpload(dir, JPEG, "image/png")).mime).toBe("image/jpeg");
    expect((await saveUpload(dir, PNG, "application/octet-stream")).mime).toBe("image/png");
  });

  it("enforces the 8 MB limit", async () => {
    const big = Buffer.alloc(runSettings().uploadMaxBytes + 1);
    PNG.copy(big);
    await expect(saveUpload(dir, big)).rejects.toMatchObject({ status: 413 });
    const exact = Buffer.alloc(runSettings().uploadMaxBytes);
    PNG.copy(exact);
    expect((await saveUpload(dir, exact)).bytes).toBe(runSettings().uploadMaxBytes);
  });

  it("only accepts uuid ids: traversal and unknown ids give null", async () => {
    const saved = await saveUpload(dir, PNG);
    for (const bad of ["../x", "..%2f..", `../${saved.id}`, `${saved.id}.png`, `${saved.id}/../${saved.id}`, "", "x".repeat(36), "/etc/passwd"]) {
      expect(await readUpload(dir, bad)).toBeNull();
    }
    expect(await readUpload(dir, "00000000-0000-4000-8000-000000000000")).toBeNull();
  });

  // Regression (round-2 review): a short read must not truncate the stored image.
  it("readUpload reads the whole image when a read returns short", async () => {
    const saved = await saveUpload(dir, PNG);
    readState.short = 8;
    try {
      const back = await readUpload(dir, saved.id);
      expect(back).not.toBeNull();
      expect(Buffer.from(back!.bytes).equals(PNG)).toBe(true);
    } finally {
      readState.short = 0;
    }
  });

  it("loadAsBase64 returns the bytes and throws on a missing id", async () => {
    const a = await saveUpload(dir, PNG);
    expect(await loadAsBase64(dir, [a.id])).toEqual([{ id: a.id, mime: "image/png", data: PNG_B64 }]);
    await expect(loadAsBase64(dir, [a.id, "00000000-0000-4000-8000-000000000000"])).rejects.toThrow(/unknown attachment/);
  });
});

// ---------------------------------------------------------------------------- HTTP: uploads

const upload = (app: ReturnType<typeof createApp>, body: BodyInit | Buffer, type = "image/png", base = "/api") =>
  app.request(`${base}/uploads`, { method: "POST", body: body as BodyInit, headers: { "content-type": type } });

describe("upload routes", () => {
  it("POST /uploads then GET /uploads/:id, legacy and project-scoped", async () => {
    const app = createApp({ projectDir: dir });
    const res = await upload(app, PNG);
    expect(res.status).toBe(201);
    const body = (await res.json()) as any;
    expect(body).toMatchObject({ mime: "image/png", bytes: PNG.length, url: `/api/uploads/${body.id}` });

    const got = await app.request(body.url);
    expect(got.status).toBe(200);
    expect(got.headers.get("content-type")).toBe("image/png");
    expect(got.headers.get("x-content-type-options")).toBe("nosniff");
    expect(got.headers.get("content-disposition")).toBe("inline");
    expect(got.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
    expect(Buffer.from(await got.arrayBuffer()).equals(PNG)).toBe(true);

    const base = `/api/projects/${projectId(dir)}`;
    const scoped = await upload(app, JPEG, "image/jpeg", base);
    expect(scoped.status).toBe(201);
    const sb = (await scoped.json()) as any;
    expect(sb).toMatchObject({ mime: "image/jpeg", url: `${base}/uploads/${sb.id}` });
    const sg = await app.request(sb.url);
    expect(sg.status).toBe(200);
    expect(sg.headers.get("content-type")).toBe("image/jpeg");
    // the same store: the legacy mount of the default project sees it too
    expect((await app.request(`/api/uploads/${sb.id}`)).status).toBe(200);
  });

  it("serves the sniffed type, not the declared one", async () => {
    const app = createApp({ projectDir: dir });
    const body = (await (await upload(app, PNG, "image/jpeg")).json()) as any;
    expect(body.mime).toBe("image/png");
    expect((await app.request(body.url)).headers.get("content-type")).toBe("image/png");
  });

  it("rejects non-images, wrong content types, bad ids and unknown ids", async () => {
    const app = createApp({ projectDir: dir });
    const fake = await upload(app, "this is text pretending to be a png", "image/png");
    expect(fake.status).toBe(415);
    expect(((await fake.json()) as any).errors[0]).toMatch(/png, jpeg, webp and gif/);
    expect((await upload(app, PNG, "application/json")).status).toBe(415);
    expect((await upload(app, "", "image/png")).status).toBe(400);
    expect((await app.request("/api/uploads/not-a-uuid")).status).toBe(400);
    expect((await app.request("/api/uploads/..%2f..%2fetc%2fpasswd")).status).not.toBe(200);
    expect((await app.request("/api/uploads/00000000-0000-4000-8000-000000000000")).status).toBe(404);
  });

  it("raises the body limit for uploads only", async () => {
    const app = createApp({ projectDir: dir });
    // 2 MB of png: over the 1 MB JSON limit, accepted as an upload
    const two = Buffer.alloc(2 * 1024 * 1024);
    PNG.copy(two);
    expect((await upload(app, two)).status).toBe(201);
    // 9 MB: past the image limit but inside the request cap -> the store says 413
    const nine = Buffer.alloc(9 * 1024 * 1024);
    PNG.copy(nine);
    const r9 = await upload(app, nine);
    expect(r9.status).toBe(413);
    expect(((await r9.json()) as any).errors[0]).toMatch(/8 MB/);
    // 11 MB: refused by the body limit
    expect((await upload(app, Buffer.alloc(11 * 1024 * 1024))).status).toBe(413);
    // everything else keeps the 1 MB cap
    const big = JSON.stringify({ goal: "x".repeat(1.5 * 1024 * 1024) });
    const r = await app.request("/api/graphs", { method: "POST", headers: JSON_HEADERS, body: big });
    expect(r.status).toBe(413);
    expect(((await r.json()) as any).errors[0]).toMatch(/1 MB/);
    const scoped = await app.request(`/api/projects/${projectId(dir)}/graphs`, { method: "POST", headers: JSON_HEADERS, body: big });
    expect(scoped.status).toBe(413);
    // the raised limit applies to POST on the uploads path only
    expect((await app.request("/api/uploads/00000000-0000-4000-8000-000000000000", { method: "POST", body: Buffer.alloc(2 * 1024 * 1024) })).status).toBe(413);
  });

  it("keeps the host and origin guards", async () => {
    const app = createApp({ projectDir: dir });
    const evil = await app.request("/api/uploads", { method: "POST", body: PNG, headers: { "content-type": "image/png", host: "evil.example" } });
    expect(evil.status).toBe(403);
    const cross = await app.request("/api/uploads", {
      method: "POST", body: PNG, headers: { "content-type": "image/png", host: "localhost:3000", origin: "http://evil.example" },
    });
    expect(cross.status).toBe(403);
    const same = await app.request("/api/uploads", {
      method: "POST", body: PNG, headers: { "content-type": "image/png", host: "localhost:3000", origin: "http://localhost:3000" },
    });
    expect(same.status).toBe(201);
  });
});

// ---------------------------------------------------------------------------- engine + Architect

type Seen = { messages: any[] };

/** A faux provider with a vision model ("seer") and a text-only one ("blind"). `script` picks each reply. */
function fauxSetup(script: (ctx: Seen, seen: Seen[]) => ReturnType<typeof fauxAssistantMessage>) {
  const faux = fauxProvider({ models: [{ id: "seer" }, { id: "blind", input: ["text"] }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const seen: Seen[] = [];
  faux.appendResponses(Array.from({ length: 100 }, () => ((ctx: Seen) => { seen.push(ctx); return script(ctx, seen); }) as any));
  const ref = (id: string) => ({ provider: faux.getModel().provider, modelId: id });
  return { models, seer: ref("seer"), blind: ref("blind"), seen };
}

const json = async (app: ReturnType<typeof createApp>, path: string, init?: RequestInit) => {
  const res = await app.request(path, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (app: ReturnType<typeof createApp>, path: string, body: unknown) =>
  json(app, path, { method: "POST", headers: JSON_HEADERS, body: JSON.stringify(body) });
const idOf = async (app: ReturnType<typeof createApp>, bytes: Buffer = PNG, type = "image/png") =>
  ((await (await upload(app, bytes, type)).json()) as any).id as string;

const settled = (e: Engine, id: number, pred: (items: any[]) => boolean = () => true): Promise<any[]> =>
  until<any[]>("the Architect to settle", async () => {
    const r = await e.items(id);
    return !r.busy && r.items.length > 0 && pred(r.items) ? r.items : false;
  });

const hasImagePart = (messages: any[]) =>
  messages.some((m) => Array.isArray(m.content) && m.content.some((p: any) => p.type === "image" && p.data === PNG_B64));

describe("sending screenshots to the Architect", () => {
  it("POST /graphs/:name/architect/messages with attachments: 400 on unknown ids, images reach the model, transcript carries ids only", async () => {
    const s = fauxSetup(() => fauxAssistantMessage("I see the screenshot."));
    engine = await createEngine({ projectDir: dir, models: s.models, onPropose: createProposeHandler(dir) });
    const app = createApp({ projectDir: dir, engine, defaultModel: s.seer });
    expect((await post(app, "/api/graphs", { name: "g", goal: "Build it" })).status).toBe(201);
    const meta = (await readArchitect(dir, "g"))!;
    await settled(engine, meta.conversationId);

    const unknown = await post(app, "/api/graphs/g/architect/messages", { text: "look", attachments: ["00000000-0000-4000-8000-000000000000"] });
    expect(unknown.status).toBe(400);
    expect(unknown.body.errors[0]).toMatch(/unknown attachment/);
    expect((await post(app, "/api/graphs/g/architect/messages", { text: "look", attachments: ["../../etc/passwd"] })).status).toBe(400);
    expect((await post(app, "/api/graphs/g/architect/messages", { text: "look", attachments: "nope" })).status).toBe(400);
    const id7 = await idOf(app);
    expect((await post(app, "/api/graphs/g/architect/messages", { text: "look", attachments: Array(6).fill(id7).map((_, i) => `00000000-0000-4000-8000-00000000000${i}`) })).status).toBe(400);
    expect((await post(app, "/api/graphs/g/architect/messages", { text: "  ", attachments: [id7] })).status).toBe(400); // text stays required

    const id = id7;
    const sent = await post(app, "/api/graphs/g/architect/messages", { text: "make it look like this", attachments: [id] });
    expect(sent.status).toBe(200);
    const items = await settled(engine, meta.conversationId, (it) => it.some((i) => i.kind === "user" && i.text === "make it look like this") && it.at(-1)?.kind === "ai");

    // the model received the image part next to the text
    expect(hasImagePart(s.seen.at(-1)!.messages)).toBe(true);
    // the transcript item carries upload ids, never base64
    const userItem = items.find((i) => i.kind === "user" && i.text === "make it look like this");
    expect(userItem.images).toEqual([{ id, mime: "image/png" }]);
    expect(JSON.stringify(items)).not.toContain(PNG_B64);
    // the hidden note names the saved path
    const note = items.find((i) => i.kind === "sys" && /shot-1/.test(i.text));
    expect(note.text).toContain(".graph/g/refs/shot-1.png");
    expect(note.text).toMatch(/read tool/);
    // architect.json remembers the screenshot
    expect((await readArchitect(dir, "g"))!.attachments).toEqual([{ id, mime: "image/png", name: "shot-1.png" }]);

    // a second message: sequential names per graph, the same upload keeps its name
    const jpegId = await idOf(app, JPEG, "image/jpeg");
    await post(app, "/api/graphs/g/architect/messages", { text: "and this one", attachments: [jpegId, id] });
    await settled(engine, meta.conversationId, (it) => it.some((i) => i.kind === "user" && i.text === "and this one") && it.at(-1)?.kind === "ai");
    expect((await readArchitect(dir, "g"))!.attachments).toEqual([
      { id, mime: "image/png", name: "shot-1.png" },
      { id: jpegId, mime: "image/jpeg", name: "shot-2.jpg" },
    ]);

    // a fresh watcher (snapshot) is small and base64-free too
    const events: any[] = [];
    const stop = await engine.watch(meta.conversationId, (e) => events.push(e));
    await stop();
    expect(events[0].type).toBe("snapshot");
    expect(JSON.stringify(events)).not.toContain(PNG_B64);
  });

  it("422 when the Architect's model does not accept images; nothing is sent or recorded", async () => {
    const s = fauxSetup(() => fauxAssistantMessage("ok"));
    engine = await createEngine({ projectDir: dir, models: s.models, onPropose: createProposeHandler(dir) });
    const app = createApp({ projectDir: dir, engine, defaultModel: s.blind });
    const id = await idOf(app);
    // first message of a new graph
    const first = await post(app, "/api/graphs", { name: "g", goal: "Build it", attachments: [id] });
    expect(first.status).toBe(422);
    expect(first.body.errors[0]).toBe(`the model ${s.blind.provider}/blind does not accept images; pick a vision model or remove the screenshot`);
    expect(await readArchitect(dir, "g")).toBeNull();

    expect((await post(app, "/api/graphs", { name: "g", goal: "Build it" })).status).toBe(201);
    const meta = (await readArchitect(dir, "g"))!;
    await settled(engine, meta.conversationId);
    const before = s.seen.length;
    const r = await post(app, "/api/graphs/g/architect/messages", { text: "look", attachments: [id] });
    expect(r.status).toBe(422);
    expect(r.body.errors[0]).toMatch(/does not accept images; pick a vision model or remove the screenshot/);
    expect((await readArchitect(dir, "g"))!.attachments).toBeUndefined();
    await sleep(100);
    expect(s.seen.length).toBe(before);
    // plain text still works
    expect((await post(app, "/api/graphs/g/architect/messages", { text: "hello" })).status).toBe(200);
  });

  it("POST /graphs with attachments: 400 for unknown ids, otherwise the goal carries the screenshots", async () => {
    const s = fauxSetup(() => fauxAssistantMessage("got it"));
    engine = await createEngine({ projectDir: dir, models: s.models, onPropose: createProposeHandler(dir) });
    const app = createApp({ projectDir: dir, engine, defaultModel: s.seer });
    const bad = await post(app, "/api/graphs", { name: "g", goal: "Build it", attachments: ["00000000-0000-4000-8000-000000000000"] });
    expect(bad.status).toBe(400);
    expect(await readArchitect(dir, "g")).toBeNull();
    const id = await idOf(app);
    const ok = await post(app, "/api/graphs", { name: "g", goal: "Build it like this", attachments: [id] });
    expect(ok.status).toBe(201);
    const meta = (await readArchitect(dir, "g"))!;
    expect(meta.attachments).toEqual([{ id, mime: "image/png", name: "shot-1.png" }]);
    const items = await settled(engine, meta.conversationId, (it) => it.at(-1)?.kind === "ai");
    expect(items.find((i) => i.kind === "user").images).toEqual([{ id, mime: "image/png" }]);
    expect(hasImagePart(s.seen[0]!.messages)).toBe(true);
  });
});

// ---------------------------------------------------------------------------- transcript items

describe("buildItems", () => {
  const uid = "11111111-2222-4333-8444-555555555555";
  it("exposes upload ids of a user entry as `images`, ignoring malformed ones", () => {
    const items = buildItems(
      [
        { id: 1, kind: "app.user", data: { images: [{ id: uid, mime: "image/png" }, { id: "../x", mime: "image/png" }, { id: uid, mime: "text/html" }, null] },
          model: [{ role: "user", content: [{ type: "text", text: "hello" }, { type: "image", data: PNG_B64, mimeType: "image/png" }] }] },
        { id: 2, kind: "pi.user", model: [{ role: "user", content: "plain" }] },
      ],
      undefined,
    );
    expect(items[0]).toEqual({ id: "e1", kind: "user", text: "hello", images: [{ id: uid, mime: "image/png" }] });
    expect(items[1]).toEqual({ id: "e2", kind: "user", text: "plain" });
    expect(JSON.stringify(items)).not.toContain(PNG_B64);
  });

  it("renders a conversation with inline base64 images without carrying the data", () => {
    const big = "A".repeat(2_000_000);
    const items = buildItems(
      [
        { id: 1, kind: "pi.user", model: [{ role: "user", content: [{ type: "image", data: big, mimeType: "image/png" }] }] },
        { id: 2, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a.png" } }] }] },
        { id: 3, kind: "pi.tool_result", model: [{ role: "toolResult", toolCallId: "c1", isError: false, content: [{ type: "image", data: big, mimeType: "image/png" }] }] },
      ],
      undefined,
    );
    expect(JSON.stringify(items).length).toBeLessThan(2000);
    const tool = items.find((i) => i.kind === "tool") as any;
    expect(tool.status).toBe("done");
    expect(tool.result).toMatch(/\[image image\/png/);
  });
});

// ---------------------------------------------------------------------------- the Architect's read tool

describe("confined image reading", () => {
  beforeEach(() => {
    mkdirSync(join(dir, "ref"), { recursive: true });
    writeFileSync(join(dir, "ref/shot.png"), PNG);
    writeFileSync(join(dir, "ref/notes.txt"), "line one\nline two\n");
    writeFileSync(join(dir, "ref/fake.png"), "not really a png\n");
  });

  it("returns the image as base64 for a vision model", async () => {
    const r = await readFileOrImage(dir, "ref/shot.png", undefined, undefined, { canSee: true });
    expect(r).toMatchObject({ type: "image", image: { rel: "ref/shot.png", mimeType: "image/png", data: PNG_B64, size: PNG.length } });
  });

  it("says so in plain text when the model cannot see images", async () => {
    const r = await readFileOrImage(dir, "ref/shot.png", undefined, undefined, { canSee: false, model: "p/blind" });
    expect(r).toEqual({ type: "text", text: "ref/shot.png is an image but the model p/blind cannot read images" });
  });

  it("still reads text and refuses other binary files", async () => {
    expect(await readFileOrImage(dir, "ref/notes.txt", undefined, undefined, { canSee: true })).toMatchObject({ type: "text", text: expect.stringContaining("line two") });
    expect(await readFileOrImage(dir, "ref/fake.png", undefined, undefined, { canSee: true })).toMatchObject({ type: "text", text: expect.stringContaining("not really a png") });
    writeFileSync(join(dir, "blob.bin"), Buffer.from([1, 2, 0, 3, 4]));
    await expect(readFileOrImage(dir, "blob.bin", undefined, undefined, { canSee: true })).rejects.toThrow(/looks like a binary file/);
    const dirRead = await readFileOrImage(dir, "ref", undefined, undefined, { canSee: true });
    expect(dirRead).toMatchObject({ type: "text", text: expect.stringContaining('"ref" is a directory. Listing:') });
    expect(dirRead.type === "text" && dirRead.text).toContain("shot.png");
    expect(dirRead.type === "text" && dirRead.text).toContain("notes.txt");
  });

  it("refuses `..`, absolute paths and symlinks out of the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-outside-"));
    writeFileSync(join(outside, "secret.png"), PNG);
    symlinkSync(join(outside, "secret.png"), join(dir, "link.png"));
    symlinkSync(outside, join(dir, "linkdir"));
    for (const p of ["../secret.png", "ref/../../secret.png", join(outside, "secret.png"), "link.png", "linkdir/secret.png"]) {
      await expect(readFileOrImage(dir, p, undefined, undefined, { canSee: true })).rejects.toBeInstanceOf(ConfineError);
      await expect(readImageTool(dir, p)).rejects.toBeInstanceOf(ConfineError);
    }
  });

  it("refuses an image over 8 MB", async () => {
    const big = Buffer.alloc(runSettings().uploadMaxBytes + 1);
    PNG.copy(big);
    writeFileSync(join(dir, "huge.png"), big);
    await expect(readFileOrImage(dir, "huge.png", undefined, undefined, { canSee: true })).rejects.toThrow(/8 MB/);
  });
});

describe("the Architect's read tool", () => {
  /** Run one Architect turn that calls `read` on `path`; returns the tool item and what the model saw afterwards. */
  async function readVia(modelId: "seer" | "blind", path: string) {
    const s = fauxSetup((ctx) =>
      ctx.messages.at(-1)?.role === "toolResult"
        ? fauxAssistantMessage("done reading")
        : fauxAssistantMessage(fauxToolCall("read", { path }), { stopReason: "toolUse" }),
    );
    engine = await createEngine({ projectDir: dir, models: s.models, onPropose: createProposeHandler(dir) });
    const cid = await engine.createArchitect({ graphName: "g", model: modelId === "seer" ? s.seer : s.blind });
    await engine.sendMessage(cid, "look at the screenshot");
    const items = await settled(engine, cid, (it) => it.at(-1)?.kind === "ai");
    const tool = items.find((i) => i.kind === "tool");
    const result = s.seen.at(-1)!.messages.at(-1);
    return { tool, result, items };
  }

  beforeEach(() => {
    mkdirSync(join(dir, "ref"), { recursive: true });
    writeFileSync(join(dir, "ref/shot.png"), PNG);
  });

  it("returns a png of the project as image content to a vision model, and keeps SSE small", async () => {
    const { tool, result, items } = await readVia("seer", "ref/shot.png");
    expect(tool).toMatchObject({ name: "read", status: "done" });
    expect(tool.result).toMatch(/\[image image\/png/);
    expect(result.role).toBe("toolResult");
    expect(result.content.some((p: any) => p.type === "image" && p.data === PNG_B64 && p.mimeType === "image/png")).toBe(true);
    expect(JSON.stringify(items)).not.toContain(PNG_B64);
    const events: any[] = [];
    const stop = await engine!.watch(await firstConversation(), (e) => events.push(e));
    await stop();
    expect(JSON.stringify(events)).not.toContain(PNG_B64);
  });

  const firstConversation = async () => {
    for (let id = 1; id < 20; id++) {
      const items = await engine!.items(id).catch(() => null);
      if (items?.items.some((i) => i.kind === "tool")) return id;
    }
    throw new Error("no conversation with a tool call");
  };

  it("answers with a plain explanation (not an error) when the model has no image input", async () => {
    const { tool } = await readVia("blind", "ref/shot.png");
    expect(tool.status).toBe("done");
    expect(tool.result).toMatch(/^ref\/shot\.png is an image but the model .*\/blind cannot read images$/);
  });

  it("refuses a `..` escape and a symlink out of the project", async () => {
    const outside = mkdtempSync(join(tmpdir(), "graphview-outside-"));
    writeFileSync(join(outside, "x.png"), PNG);
    symlinkSync(join(outside, "x.png"), join(dir, "ref/escape.png"));
    const up = await readVia("seer", "../x.png");
    expect(up.tool.status).toBe("error");
    expect(up.tool.result).toMatch(/\.\./);
    await engine!.close();
    engine = undefined;
    const link = await readVia("seer", "ref/escape.png");
    expect(link.tool.status).toBe("error");
    expect(link.tool.result).toMatch(/outside the project/);
  });
});

// ---------------------------------------------------------------------------- reference screenshots (apply)

describe("Apply saves the reference screenshots", () => {
  async function setup() {
    const s = fauxSetup(() => fauxAssistantMessage("ok"));
    engine = await createEngine({ projectDir: dir, models: s.models, onPropose: createProposeHandler(dir) });
    const app = createApp({ projectDir: dir, engine, defaultModel: s.seer });
    return { s, app, engine };
  }
  const propose = (name: string, conversationId: number) => createProposeHandler(dir)(conversationId, validGraph(name));
  const refs = (name: string) => join(dir, ".graph", name, "refs");

  it("copies every recorded screenshot to .graph/<graph>/refs/ and tells the Architect", async () => {
    const { app, engine: eng } = await setup();
    const a = await idOf(app);
    expect((await post(app, "/api/graphs", { name: "g", goal: "Build it", attachments: [a] })).status).toBe(201);
    const meta = (await readArchitect(dir, "g"))!;
    await settled(eng, meta.conversationId, (it) => it.at(-1)?.kind === "ai");
    const b = await idOf(app, JPEG, "image/jpeg");
    await post(app, "/api/graphs/g/architect/messages", { text: "second", attachments: [b] });
    await settled(eng, meta.conversationId, (it) => it.some((i) => i.kind === "user" && i.text === "second") && it.at(-1)?.kind === "ai");

    expect((await propose("g", meta.conversationId)).ok).toBe(true);
    const applied = await post(app, "/api/graphs/g/proposal/approve", {});
    expect(applied.status).toBe(200);
    expect(applied.body.refs).toEqual({ saved: [".graph/g/refs/shot-1.png", ".graph/g/refs/shot-2.jpg"], problems: [] });
    expect(readFileSync(join(refs("g"), "shot-1.png")).equals(PNG)).toBe(true);
    expect(readFileSync(join(refs("g"), "shot-2.jpg")).equals(JPEG)).toBe(true);
    expect(readdirSync(refs("g")).sort()).toEqual(["shot-1.png", "shot-2.jpg"]);
    // Apply adds only graph.json and refs/ alongside the title metadata saved at creation.
    expect(readdirSync(join(dir, ".graph", "g")).sort()).toEqual(["graph.json", "meta.json", "refs"]);
    const items = (await eng.items(meta.conversationId)).items;
    expect(items.some((i) => i.kind === "sys" && /Proposal saved as v1/.test(i.text) && /shot-1\.png/.test(i.text))).toBe(true);
    // the validated graph needs no declaration of the screenshot files
    const g = JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8"));
    expect(g.nodes).toHaveLength(2);
  });

  it("never overwrites a different file, accepts an identical one, and survives a missing upload", async () => {
    const { app, engine: eng } = await setup();
    const a = await idOf(app);
    await post(app, "/api/graphs", { name: "g", goal: "Build it", attachments: [a] });
    const meta = (await readArchitect(dir, "g"))!;
    await settled(eng, meta.conversationId, (it) => it.at(-1)?.kind === "ai");
    const b = await idOf(app, JPEG, "image/jpeg");
    await post(app, "/api/graphs/g/architect/messages", { text: "second", attachments: [b] });
    await settled(eng, meta.conversationId, (it) => it.some((i) => i.kind === "user" && i.text === "second") && it.at(-1)?.kind === "ai");

    mkdirSync(refs("g"), { recursive: true });
    writeFileSync(join(refs("g"), "shot-1.png"), "the user's own file");
    rmUpload(b);
    await propose("g", meta.conversationId);
    const logs: string[] = [];
    const out = await applyProposal(dir, "g", eng, (m) => logs.push(m));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(readFileSync(join(refs("g"), "shot-1.png"), "utf8")).toBe("the user's own file");
    expect(existsSync(join(refs("g"), "shot-2.jpg"))).toBe(false);
    expect(out.result.refs!.saved).toEqual([]);
    expect(out.result.refs!.problems).toHaveLength(2);
    expect(out.result.refs!.problems.join("\n")).toMatch(/shot-1\.png: a different file already exists/);
    expect(out.result.refs!.problems.join("\n")).toMatch(/shot-2\.jpg: the uploaded file is missing/);
    expect(logs.some((l) => /missing/.test(l))).toBe(true);
    expect(existsSync(join(dir, ".graph", "g", "graph.json"))).toBe(true); // the apply itself succeeded
    const items = (await eng.items(meta.conversationId)).items;
    expect(items.some((i) => i.kind === "sys" && /could not be saved/.test(i.text))).toBe(true);

    // an identical file counts as saved
    writeFileSync(join(refs("g"), "shot-1.png"), PNG);
    await propose("g", meta.conversationId);
    const again = await applyProposal(dir, "g", eng, () => {});
    expect(again.ok && again.result.refs!.saved).toEqual([".graph/g/refs/shot-1.png"]);
  });

  // Two full faux-engine conversations (create+propose+approve x2): exceeds the 5s default on slower CI runners.
  it("a graph without screenshots writes no refs folder, and deleting a graph leaves other graphs' refs alone", { timeout: 30_000 }, async () => {
    const { app, engine: eng } = await setup();
    await post(app, "/api/graphs", { name: "plain", goal: "Build it" });
    const plain = (await readArchitect(dir, "plain"))!;
    await settled(eng, plain.conversationId);
    await propose("plain", plain.conversationId);
    const r = await post(app, "/api/graphs/plain/proposal/approve", {});
    expect(r.status).toBe(200);
    expect(r.body.refs).toBeUndefined();
    expect(existsSync(refs("plain"))).toBe(false);

    const a = await idOf(app);
    await post(app, "/api/graphs", { name: "shots", goal: "Build it", attachments: [a] });
    const shots = (await readArchitect(dir, "shots"))!;
    await settled(eng, shots.conversationId, (it) => it.at(-1)?.kind === "ai");
    await propose("shots", shots.conversationId);
    expect((await post(app, "/api/graphs/shots/proposal/approve", {})).status).toBe(200);
    expect(existsSync(join(refs("shots"), "shot-1.png"))).toBe(true);
    const del = await json(app, "/api/graphs/plain", { method: "DELETE" });
    expect(del.status).toBe(200);
    expect(existsSync(join(refs("shots"), "shot-1.png"))).toBe(true);
  });

  const rmUpload = (id: string) => {
    const folder = uploadsDir(dir);
    for (const f of readdirSync(folder)) if (f.startsWith(id)) writeFileSync(join(folder, f), "gone");
  };
});

// ---------------------------------------------------------------------------- apply validation

describe("applyProposal validation", () => {
  const proposalPathFor = (name: string) => join(projectDataDir(dir), "graphs", name, "proposal.json");

  /** graph.json (validGraph "g") on disk plus a hand-written proposal.json based on its exact bytes. */
  const seed = (proposalGraph: unknown): string => {
    mkdirSync(join(dir, ".graph", "g"), { recursive: true });
    const raw = `${JSON.stringify(validGraph("g"), null, 2)}\n`;
    writeFileSync(join(dir, ".graph", "g", "graph.json"), raw);
    const proposal = {
      graph: proposalGraph, diff: [], createdAt: new Date().toISOString(),
      base: { version: 1, sha256: createHash("sha256").update(raw).digest("hex") },
    };
    mkdirSync(join(projectDataDir(dir), "graphs", "g"), { recursive: true });
    writeFileSync(proposalPathFor("g"), `${JSON.stringify(proposal, null, 2)}\n`);
    return raw;
  };

  it("refuses a hand-edited proposal with a route on a non-condition edge (400, graph unchanged, proposal kept)", async () => {
    const bad = { ...validGraph("g"), edges: [{ from: "a", to: "b", label: "src/a.ts", route: "pass" }] };
    const raw = seed(bad);
    const app = createApp({ projectDir: dir });
    const res = await post(app, "/api/graphs/g/proposal/approve", {});
    expect(res.status).toBe(400);
    expect(res.body.errors.join("\n")).toMatch(/proposal is invalid/);
    expect(res.body.errors.join("\n")).toMatch(/route is only allowed on edges leaving a condition/);
    expect(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8")).toBe(raw);
    expect(existsSync(proposalPathFor("g"))).toBe(true);
  });

  it("refuses a proposal whose graph name does not match the graph", async () => {
    const raw = seed({ ...validGraph("g"), name: "other" });
    const out = await applyProposal(dir, "g", null, () => {});
    expect(out).toMatchObject({ ok: false, status: 400 });
    if (out.ok) return;
    expect(out.error).toMatch(/graph name must be "g", not "other"/);
    expect(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8")).toBe(raw);
    expect(existsSync(proposalPathFor("g"))).toBe(true);
  });

  it("refuses a corrupt proposal.json with a 400 instead of throwing", async () => {
    const raw = seed(validGraph("g"));
    writeFileSync(proposalPathFor("g"), "{ not json");
    const app = createApp({ projectDir: dir });
    const res = await post(app, "/api/graphs/g/proposal/approve", {});
    expect(res.status).toBe(400);
    expect(res.body.errors.join("\n")).toMatch(/proposal is invalid/);
    expect(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8")).toBe(raw);
    expect(existsSync(proposalPathFor("g"))).toBe(true);
  });

  it("discard deletes a corrupt proposal.json", async () => {
    seed(validGraph("g"));
    writeFileSync(proposalPathFor("g"), "{ not json");
    const app = createApp({ projectDir: dir });
    const res = await post(app, "/api/graphs/g/proposal/discard", {});
    expect(res.status).toBe(200);
    expect(existsSync(proposalPathFor("g"))).toBe(false);
  });

  it("run refuses a corrupt proposal.json with a 409 instead of throwing", async () => {
    seed(validGraph("g"));
    writeFileSync(proposalPathFor("g"), "{ not json");
    const app = createApp({ projectDir: dir, engine: {} as unknown as Engine });
    const res = await post(app, "/api/graphs/g/run", {});
    expect(res.status).toBe(409);
    expect(res.body.errors.join("\n")).toMatch(/unreadable/);
  });

  it("still applies a valid hand-written proposal", async () => {
    seed({ ...validGraph("g"), goal: "Changed goal" });
    const out = await applyProposal(dir, "g", null, () => {});
    expect(out.ok).toBe(true);
    const applied = JSON.parse(readFileSync(join(dir, ".graph", "g", "graph.json"), "utf8"));
    expect(applied.goal).toBe("Changed goal");
    expect(existsSync(proposalPathFor("g"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------- prompts

describe("prompts", () => {
  it("the Architect prompt explains screenshots and the saved path", () => {
    const p = architectPrompt("ui");
    expect(p).toMatch(/Screenshots and images/);
    expect(p).toContain(".graph/ui/refs/");
    expect(p).toMatch(/describe the important details/);
  });
  it("the node prompt mentions image files and the refs folder", () => {
    const p = nodePrompt({ id: "a", title: "A", prompt: "do it", input: { files: [] }, output: { files: ["x"], summary: true } });
    expect(p).toMatch(/read tool can open image files/);
    expect(p).toContain(".graph/<graph>/refs/");
    // In a real graph the node gets the absolute refs folder, since it runs in a lane clone.
    const abs = nodePrompt({ id: "a", title: "A", prompt: "do it", input: { files: [] }, output: { files: ["x"], summary: true } }, undefined, "/home/user/project/.graph/g/refs");
    expect(abs).toContain("/home/user/project/.graph/g/refs/");
    // Join nodes run in a lane too: their prompt cites the same absolute refs folder.
    const join = nodePrompt({ id: "j", title: "J", kind: "join", join: { mode: "merge-all" }, prompt: "merge it", input: { files: [] }, output: { files: ["x"], summary: true } }, undefined, "/home/user/project/.graph/g/refs");
    expect(join).toContain("/home/user/project/.graph/g/refs/");
    // A lane node without the refs folder is not told to open a path its clone lacks.
    const lane = nodePrompt({ id: "a", title: "A", prompt: "do it", input: { files: [] }, output: { files: ["x"], summary: true } }, "/home/user/lanes/a");
    expect(lane).not.toContain(".graph/<graph>/refs/");
    expect(lane).not.toContain("read tool can open image files");
    // With the folder granted, the lane node gets the absolute path.
    const laneRefs = nodePrompt({ id: "a", title: "A", prompt: "do it", input: { files: [] }, output: { files: ["x"], summary: true } }, "/home/user/lanes/a", "/home/user/project/.graph/g/refs");
    expect(laneRefs).toContain("/home/user/project/.graph/g/refs/");
    expect(laneRefs).not.toContain(".graph/<graph>/refs/");
  });
});

// ---------------------------------------------------------------------------- model `images` flag

describe("endpoint models and images", () => {
  it("custom endpoint models default to text only and map images:true to image input", () => {
    const checked = checkEndpointModels([{ id: "v", images: true }, { id: "t" }, { id: "f", images: false }]);
    expect(checked.ok).toBe(true);
    if (!checked.ok) return;
    expect(checked.value).toEqual([{ id: "v", images: true }, { id: "t" }, { id: "f" }]);
    const models = endpointModels({ id: "ep", name: "EP", baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: checked.value });
    expect(models.map((m) => m.input)).toEqual([["text", "image"], ["text"], ["text"]]);
    expect(checkEndpointModels([{ id: "v", images: "yes" }])).toMatchObject({ ok: false });
  });
});
