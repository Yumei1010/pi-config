import { basename, dirname } from "node:path";
import { loadRagConfig, embedTexts, modelKey, type RagConfig } from "./embedding.ts";
import { globalMemoryPath, projectMemoryPath } from "./files.ts";
import { IndexJobs } from "./index-jobs.ts";
import { loadScopeView, withScopeView } from "./indexing.ts";
import { readVectors, saveVectors } from "./store.ts";
import { LOCAL_BATCH_SIZE } from "./local-encoder.ts";

type Scope = "project" | "global";
interface Options { scopes?: Scope[]; maxBatches?: number; force?: boolean; signal?: AbortSignal; }
interface Result { indexed: number; pending: number; }
const jobs = new IndexJobs<Result>();

/** A batch operates on a stable list of IDs. Recheck them before the next request and
 * at writeback. Edits made mid-scan remain pending for the next incremental pass. */
async function indexSource(cwd: string, scope: Scope, config: RagConfig, options: Options): Promise<Result> {
  const initial = await loadScopeView(cwd, scope);
  if (!initial) return { indexed: 0, pending: 0 };
  const key = modelKey(config);
  const cached = readVectors(initial.index, key);
  const todo = initial.index.chunks.filter((chunk) => options.force || !cached.has(chunk.id));
  const limit = Math.min(todo.length, (options.maxBatches ?? 1) * 32);
  const context = scope === "global" ? "全局记忆" : `项目 ${basename(dirname(dirname(initial.file)))}`;
  // Short local jobs let interactive queries interleave with the same CPU worker.
  const batchSize = config.mode === "local" ? LOCAL_BATCH_SIZE : 32;
  let indexed = 0;
  let live: Set<string> | undefined;
  for (let offset = 0; offset < limit; offset += batchSize) {
    options.signal?.throwIfAborted();
    const batch = todo.slice(offset, Math.min(offset + batchSize, limit)).filter((chunk) => !live || live.has(chunk.id));
    if (!batch.length) continue;
    if (JSON.stringify(await loadRagConfig()) !== JSON.stringify(config)) throw new Error("索引配置已改变，已停止剩余批次");
    options.signal?.throwIfAborted();
    const vectors = await embedTexts(config, batch.map((chunk) => config.mode === "local" ? chunk.text
      : `${context}\n章节 ${chunk.section}\n${chunk.text}`.slice(0, 6000)), options.signal);
    const saved = await withScopeView(cwd, scope, (fresh) => {
      options.signal?.throwIfAborted();
      const ids = new Set(fresh.index.chunks.map((chunk) => chunk.id));
      const updates = batch.flatMap((chunk, i) => ids.has(chunk.id) ? [{ id: chunk.id, vector: vectors[i] }] : []);
      saveVectors(fresh.index, key, updates);
      return { ids, count: updates.length };
    });
    if (!saved) return { indexed, pending: 0 };
    live = saved.ids;
    indexed += saved.count;
  }
  const fresh = await loadScopeView(cwd, scope);
  const stored = fresh ? readVectors(fresh.index, key) : new Map();
  return { indexed, pending: fresh?.index.chunks.filter((chunk) => !stored.has(chunk.id)).length ?? 0 };
}

/** Disk connections and writer locks are never held across inference. */
export async function indexVectors(cwd: string, options: Options = {}, configured?: RagConfig): Promise<Result> {
  const config = configured ?? await loadRagConfig();
  const total = { indexed: 0, pending: 0 };
  if (!config) return total;
  for (const scope of options.scopes ?? ["project", "global"]) {
    const file = scope === "global" ? globalMemoryPath() : projectMemoryPath(cwd);
    const result = await jobs.run(file + ":" + modelKey(config), options, () => indexSource(cwd, scope, config, options));
    total.indexed += result.indexed;
    total.pending += result.pending;
  }
  return total;
}
