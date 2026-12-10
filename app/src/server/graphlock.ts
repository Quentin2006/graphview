// One lock per (project, graph), shared by the HTTP routes (app.ts) and the Architect's edit_graph
// handler (architect.ts, via the engine): a graph.json writer on either side must not land between
// another writer's read/CAS check and its write.
const pending = new Map<string, Promise<unknown>>();

export function withGraphLock<T>(projectDir: string, name: string, fn: () => Promise<T>): Promise<T> {
  const key = `${projectDir}\0${name}`;
  const run = (pending.get(key) ?? Promise.resolve()).catch(() => {}).then(fn);
  pending.set(key, run);
  return run.finally(() => { if (pending.get(key) === run) pending.delete(key); });
}
