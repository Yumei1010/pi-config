import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { enrichPending } from "./enrichment.ts";
import { loadRagConfig } from "./embedding.ts";
import { indexVectors } from "./vector-indexer.ts";

/** Default to an isolated memory worker; vector indexing remains optional. */
export async function maintainIndex(ctx: ExtensionContext, cwd: string, options: {
  scope?: "global" | "project"; maxBatches?: number; force?: boolean; signal?: AbortSignal;
} = {}): Promise<{ enriched: number; pending: number; error?: string }> {
  try {
    if (!await loadRagConfig()) return await enrichPending(ctx, cwd, options);
    const result = await indexVectors(cwd, { ...options, scopes: options.scope ? [options.scope] : undefined });
    return { enriched: result.indexed, pending: result.pending };
  } catch (error) {
    return { enriched: 0, pending: 0, error: error instanceof Error ? error.message : "记忆索引失败" };
  }
}
