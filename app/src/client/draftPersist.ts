/**
 * Debounced draft persistence that is flushed, never dropped, when its owner goes away.
 * `schedule` replaces any pending write; `flush` writes it now (target switch or unmount);
 * `cancel` discards it (empty or oversized draft).
 */
export function createDraftPersist(write: (key: string, value: string) => void, delay = 300) {
  let pending: { key: string; value: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { if (timer !== undefined) { clearTimeout(timer); timer = undefined; } };
  const take = () => { stop(); const p = pending; pending = null; return p; };
  return {
    schedule(key: string, value: string) {
      stop();
      pending = { key, value };
      timer = setTimeout(() => { const p = take(); if (p) write(p.key, p.value); }, delay);
    },
    flush() { const p = take(); if (p) write(p.key, p.value); },
    cancel() { pending = null; stop(); },
  };
}

export type DraftPersist = ReturnType<typeof createDraftPersist>;
