import "./attachments.css";
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "./api.ts";
import { RUN_NUMBER_SPECS } from "../shared/settings.ts";
import { humanizeBytes } from "./runSettings.ts";

/** Fallbacks until the run settings load (or if they fail to): the settings' own defaults. */
export const MAX_IMAGES = RUN_NUMBER_SPECS.maxAttachments.default;
export const MAX_IMAGE_BYTES = RUN_NUMBER_SPECS.uploadMaxBytes.default;

/** The run settings that bound attachments (`maxAttachments` / `uploadMaxBytes` in Settings -> Run limits). */
export interface AttachmentLimits {
  maxAttachments?: number;
  maxBytes?: number;
}

export interface AttachmentFileLike { name: string; type: string; size: number }

const saneLimit = (n: number | undefined, fallback: number): number =>
  typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback;

/** Files a composer may accept under `limits`, given how many are already attached, plus why the rest were refused. */
export function selectAttachments<F extends AttachmentFileLike>(
  files: Iterable<F>,
  existingCount: number,
  { maxAttachments, maxBytes }: AttachmentLimits,
): { accepted: F[]; problems: string[] } {
  const maxCount = saneLimit(maxAttachments, MAX_IMAGES);
  const maxSize = saneLimit(maxBytes, MAX_IMAGE_BYTES);
  let count = existingCount;
  const accepted: F[] = [];
  const problems: string[] = [];
  for (const file of files) {
    if (!IMAGE_TYPES.includes(file.type)) { problems.push(`${file.name || "That file"} is not a PNG, JPEG, WebP or GIF image.`); continue; }
    if (file.size > maxSize) { problems.push(`${file.name || "That image"} is larger than ${humanizeBytes(maxSize)}.`); continue; }
    if (count >= maxCount) { problems.push(`At most ${maxCount} images per message.`); break; }
    count++;
    accepted.push(file);
  }
  return { accepted, problems: [...new Set(problems)] };
}
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"];
export const IMAGE_ACCEPT = IMAGE_TYPES.join(",");

export interface PendingImage {
  localId: string;
  file: Blob;
  previewUrl: string;
  status: "uploading" | "ready" | "error";
  /** Server upload id once status is "ready". */
  id?: string;
  error?: string;
}

export interface UseAttachmentsOptions {
  /** Uploads one file (ProjectApi.uploadImage). */
  upload: (file: Blob) => Promise<{ id: string }>;
  /** When set, adding images is refused with this message (e.g. the model has no vision). */
  blockedReason?: string | null;
  /** Effective run-setting limits; the defaults apply when unset or not yet loaded. */
  maxAttachments?: number;
  maxBytes?: number;
}

const errMsg = (e: unknown): string => (e instanceof ApiError ? e.errors.join("; ") : e instanceof Error ? e.message : String(e));
let seq = 0;

/** Pending screenshots of one composer: uploads start as soon as a file is added. */
export function useAttachments({ upload, blockedReason, maxAttachments, maxBytes }: UseAttachmentsOptions) {
  const [items, setItems] = useState<PendingImage[]>([]);
  const [message, setMessage] = useState("");
  const live = useRef<PendingImage[]>([]);
  live.current = items;
  const uploadRef = useRef(upload);
  uploadRef.current = upload;
  const blocked = useRef(blockedReason);
  blocked.current = blockedReason;
  const limits = useRef<AttachmentLimits>({ maxAttachments, maxBytes });
  limits.current = { maxAttachments, maxBytes };

  useEffect(() => () => { for (const it of live.current) URL.revokeObjectURL(it.previewUrl); }, []);

  const patch = useCallback((localId: string, p: Partial<PendingImage>) => {
    setItems((cur) => cur.map((it) => (it.localId === localId ? { ...it, ...p } : it)));
  }, []);

  const start = useCallback((localId: string, file: Blob) => {
    uploadRef.current(file).then(
      (r) => patch(localId, { status: "ready", id: r.id, error: undefined }),
      (e) => patch(localId, { status: "error", error: errMsg(e) }),
    );
  }, [patch]);

  const addFiles = useCallback((files: Iterable<File> | ArrayLike<File>) => {
    const list = Array.from(files);
    if (!list.length) return;
    if (blocked.current) { setMessage(blocked.current); return; }
    const { accepted, problems } = selectAttachments(list, live.current.length, limits.current);
    const added = accepted.map((file) => ({ localId: `att-${++seq}`, file, previewUrl: URL.createObjectURL(file), status: "uploading" as const }));
    setMessage(problems.join(" "));
    if (!added.length) return;
    setItems((cur) => [...cur, ...added]);
    for (const a of added) start(a.localId, a.file);
  }, [start]);

  const remove = useCallback((localId: string) => {
    const it = live.current.find((x) => x.localId === localId);
    if (it) URL.revokeObjectURL(it.previewUrl);
    setItems((cur) => cur.filter((x) => x.localId !== localId));
    setMessage("");
  }, []);

  const retry = useCallback((localId: string) => {
    const it = live.current.find((x) => x.localId === localId);
    if (!it) return;
    patch(localId, { status: "uploading", error: undefined });
    start(localId, it.file);
  }, [patch, start]);

  const clear = useCallback(() => {
    for (const it of live.current) URL.revokeObjectURL(it.previewUrl);
    setItems([]);
    setMessage("");
  }, []);

  const ready = useMemo(() => items.filter((i) => i.status === "ready" && i.id).map((i) => i.id!), [items]);
  const busy = items.some((i) => i.status === "uploading");
  const failed = items.some((i) => i.status === "error");
  return { items, ready, busy, failed, message, setMessage, addFiles, remove, retry, clear };
}

export type AttachmentsApi = ReturnType<typeof useAttachments>;

/** Image files out of a clipboard / drag payload. */
function imageFiles(dt: DataTransfer | null): File[] {
  if (!dt) return [];
  const out: File[] = [];
  for (const f of Array.from(dt.files ?? [])) if (f.type.startsWith("image/")) out.push(f);
  if (!out.length) {
    for (const it of Array.from(dt.items ?? [])) {
      if (it.kind === "file" && it.type.startsWith("image/")) { const f = it.getAsFile(); if (f) out.push(f); }
    }
  }
  return out;
}

/** Textarea onPaste: pasted images become attachments; plain text paste is untouched. */
export function pasteImages(e: ClipboardEvent<HTMLElement>, addFiles: (files: File[]) => void) {
  const files = imageFiles(e.clipboardData);
  if (!files.length) return;
  // Screenshots come without text; if the clipboard also carries text let it paste normally.
  if (!e.clipboardData.getData("text/plain")) e.preventDefault();
  addFiles(files);
}

/** Drag-and-drop of image files onto an element (spread `props` on it; `over` drives the highlight). */
export function useDropZone(addFiles: (files: File[]) => void) {
  const [over, setOver] = useState(false);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const props = {
    onDragEnter: (e: DragEvent<HTMLElement>) => { if (hasFiles(e)) { e.preventDefault(); setOver(true); } },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      setOver(true);
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(false);
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setOver(false);
      const files = Array.from(e.dataTransfer.files ?? []);
      if (files.length) addFiles(files);
    },
  };
  return { over, props };
}

const ClipIcon = () => (
  <svg className="ic" viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="m13.2 7.4-5.1 5.1a3.1 3.1 0 0 1-4.4-4.4l5.3-5.3a2.1 2.1 0 0 1 3 3L6.6 11.2a1.1 1.1 0 0 1-1.5-1.5l4.9-4.9" />
  </svg>
);

/** Paperclip button with a hidden multi-file input. */
export function AttachButton({ onFiles, disabled, title }: { onFiles: (files: File[]) => void; disabled?: boolean; title?: string }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" className="att-btn" title={title ?? "Attach screenshots"} aria-label="Attach images"
        disabled={disabled} onClick={() => input.current?.click()}>
        <ClipIcon />
      </button>
      <input ref={input} type="file" hidden multiple accept={IMAGE_ACCEPT} tabIndex={-1}
        onChange={(e) => { const f = Array.from(e.target.files ?? []); e.target.value = ""; if (f.length) onFiles(f); }} />
    </>
  );
}

/** Thumbnails of the pending images above the textarea. */
export function AttachmentStrip({ items, onRemove, onRetry }: {
  items: PendingImage[]; onRemove: (localId: string) => void; onRetry: (localId: string) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="att-strip">
      {items.map((it) => (
        <div key={it.localId} className={`att-thumb ${it.status}`} title={it.status === "error" ? it.error : undefined}>
          <img src={it.previewUrl} alt="Attached screenshot" draggable={false} />
          {it.status === "uploading" && <span className="att-spin" role="status" aria-label="Uploading" />}
          {it.status === "error" && (
            <button type="button" className="att-retry" title={`${it.error ?? "Upload failed"} - click to retry`} aria-label="Retry upload"
              onClick={() => onRetry(it.localId)}>
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.5v3h-3" /></svg>
            </button>
          )}
          <button type="button" className="att-x" title="Remove" aria-label="Remove image" onClick={() => onRemove(it.localId)}>
            <svg viewBox="0 0 16 16" width="9" height="9" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
          </button>
        </div>
      ))}
    </div>
  );
}

/** Modal with the full image. Esc or a click on the backdrop closes it. */
export function Lightbox({ src, alt, onClose }: { src: string; alt?: string; onClose: () => void }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.stopPropagation(); onClose(); } };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);
  return createPortal(
    <div className="lb-back" role="dialog" aria-modal="true" aria-label="Image preview" onClick={onClose}>
      <img className="lb-img" src={src} alt={alt ?? "Screenshot"} onClick={(e) => e.stopPropagation()} />
      <button type="button" className="lb-close" aria-label="Close" title="Close (Esc)" onClick={onClose}>
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="m4 4 8 8M12 4l-8 8" /></svg>
      </button>
    </div>,
    document.body,
  );
}

/** Sent screenshots inside a user bubble; a click opens the lightbox. */
export function ChatImages({ images, uploadUrl }: { images: Array<{ id: string; mime: string }>; uploadUrl: (id: string) => string }): ReactNode {
  const [open, setOpen] = useState<string | null>(null);
  const close = useCallback(() => setOpen(null), []);
  if (!images.length) return null;
  return (
    <>
      <div className="chat-images">
        {images.map((im) => (
          <button key={im.id} type="button" className="chat-img" title="Open image" onClick={() => setOpen(im.id)}>
            <img src={uploadUrl(im.id)} alt="Screenshot" loading="lazy" decoding="async" />
          </button>
        ))}
      </div>
      {open && <Lightbox src={uploadUrl(open)} onClose={close} />}
    </>
  );
}
