import { describe, expect, it } from "vitest";
import { MAX_IMAGE_BYTES, MAX_IMAGES, selectAttachments } from "./Attachments.tsx";
import { RUN_NUMBER_SPECS } from "../shared/settings.ts";

const img = (name: string, size = 10, type = "image/png") => ({ name, type, size });

describe("composer attachment limits follow the run settings", () => {
  it("defaults match the run-setting defaults when no limits are given", () => {
    expect(MAX_IMAGES).toBe(RUN_NUMBER_SPECS.maxAttachments.default);
    expect(MAX_IMAGE_BYTES).toBe(RUN_NUMBER_SPECS.uploadMaxBytes.default);
    const files = Array.from({ length: 6 }, (_, i) => img(`shot-${i}.png`));
    const { accepted, problems } = selectAttachments(files, 0, {});
    expect(accepted).toHaveLength(RUN_NUMBER_SPECS.maxAttachments.default);
    expect(problems).toEqual([`At most ${RUN_NUMBER_SPECS.maxAttachments.default} images per message.`]);
  });

  it("a lowered maxAttachments refuses the extra image early, counting ones already attached", () => {
    const { accepted, problems } = selectAttachments([img("a.png"), img("b.png")], 1, { maxAttachments: 2 });
    expect(accepted.map((f) => f.name)).toEqual(["a.png"]);
    expect(problems).toEqual(["At most 2 images per message."]);
  });

  it("a lowered uploadMaxBytes gives the early client message instead of a late server error", () => {
    const { accepted, problems } = selectAttachments([img("shot.png", 3000)], 0, { maxBytes: 2048 });
    expect(accepted).toEqual([]);
    expect(problems).toEqual(["shot.png is larger than 2 KB."]);
  });

  it("a raised uploadMaxBytes lets through a file over the old 8 MB client cap", () => {
    const big = img("big.png", 9 * 1024 * 1024);
    expect(selectAttachments([big], 0, {}).accepted).toEqual([]);
    expect(selectAttachments([big], 0, { maxBytes: 16 * 1024 * 1024 }).accepted).toEqual([big]);
  });

  it("a raised maxAttachments lets through more than the old 5", () => {
    const files = Array.from({ length: 7 }, (_, i) => img(`shot-${i}.png`));
    expect(selectAttachments(files, 0, { maxAttachments: 10 }).accepted).toHaveLength(7);
  });

  it("still refuses non-images regardless of limits", () => {
    const { accepted, problems } = selectAttachments([img("notes.txt", 10, "text/plain")], 0, { maxAttachments: 20, maxBytes: 100_000_000 });
    expect(accepted).toEqual([]);
    expect(problems).toEqual(["notes.txt is not a PNG, JPEG, WebP or GIF image."]);
  });
});
