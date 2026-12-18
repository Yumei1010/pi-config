import { basename, dirname } from "node:path";
import { loadRagConfig, embedTexts, modelKey } from "./embedding.ts";
import { loadScopeView, withScopeView } from "./indexing.ts";
import { readVectors, saveVectors } from "./store.ts";

const running = new Map<string, Promise<{ indexed: number; pending: number }>>();

/** Incremental background work. Disk connections are never held across network requests. */
export async function indexVectors(cwd: string, options: {
  scopes?: Array<"project" | "global">; maxBatches?: number; force?: boolean; signal?: AbortSignal;
} = {}): Promise<{ indexed: number; pending: number }> {
  const config = await loadRagConfig();
  if (!config) return { indexed: 0, pending: 0 };
  let indexed = 0;
  let pending = 0;
  for (const scope of options.scopes ?? ["project", "global"]) {
    options.signal?.throwIfAborted();
    const initial = await loadScopeView(cwd, scope);
    if (!initial) continue;
    const key = `${initial.file}:${modelKey(config)}`;
    const existing = running.get(key);
    if (existing) {
      const result = await existing;
      if (!options.force) { indexed += result.indexed; pending += result.pending; continue; }
    }
    const work = (async () => {
      let count = 0;
      const cached = readVectors(initial.index, modelKey(config));
      const todo = initial.index.chunks.filter((chunk) => options.force || !cached.has(chunk.id));
      const limit = Math.min(todo.length, (options.maxBatches ?? 1) * 32);
      for (let offset = 0; offset < limit; offset += 32) {
        options.signal?.throwIfAborted();
        const batch = todo.slice(offset, Math.min(offset + 32, limit));
        const context = scope === "global" ? "全局记忆" : `项目 ${basename(dirname(dirname(initial.file)))}`;
        const vectors = await embedTexts(config, batch.map((chunk) => `${context}\n章节 ${chunk.section}\n${chunk.text}`.slice(0, 6000)), options.signal);
        // Refresh the source before saving: deletes/rewrites during the request cannot be revived.
        const added = await withScopeView(cwd, scope, (fresh) => {
          options.signal?.throwIfAborted();
          const live = new Set(fresh.index.chunks.map((chunk) => chunk.id));
          const updates = batch.flatMap((chunk, i) => live.has(chunk.id) ? [{ id: chunk.id, vector: vectors[i] }] : []);
          saveVectors(fresh.index, modelKey(config), updates);
          return updates.length;
        });
        if (added == null) return { indexed: count, pending: 0 };
        count += added;
      }
      const fresh = await loadScopeView(cwd, scope);
      const stored = fresh ? readVectors(fresh.index, modelKey(config)) : new Map();
      return { indexed: count, pending: fresh?.index.chunks.filter((chunk) => !stored.has(chunk.id)).length ?? 0 };
    })();
    running.set(key, work);
    try { const result = await work; indexed += result.indexed; pending += result.pending; }
    finally { if (running.get(key) === work) running.delete(key); }
  }
  return { indexed, pending };
}
