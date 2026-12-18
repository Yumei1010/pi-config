import { loadSourceView, type MemoryScope } from "./indexing.ts";
import { globalMemoryPath, projectMemoryPath } from "./files.ts";
import { loadEntries } from "./entries.ts";
import { libraries } from "./libraries.ts";
import { loadRagConfig, modelKey, embedQuery } from "./embedding.ts";
import { readVectors } from "./store.ts";
import { identifierQuery, scoreItems, toHit, type RetrievedChunk } from "./lexical.ts";

export const MIN_RELEVANCE = 1;
export const hitKey = (hit: Pick<RetrievedChunk, "sourcePath" | "id">) => `${hit.sourcePath}:${hit.id}`;
export type ScopeFilter = readonly ("project" | "global")[];
interface SemanticStatus {
  mode: "local" | "vector";
  state: "pending" | "used" | "failed";
  threshold: number;
}

export function isGenericQuery(query: string): boolean {
  return /^(继续|接下来|下一步|接着|继续吧|go on|continue|next|proceed|ok|okay|好|可以)?$/i.test(query.trim());
}

/** RRF fuses ranks, not incomparable BM25 and cosine scores. */
export function fuseRanks(lists: RetrievedChunk[][]): RetrievedChunk[] {
  const merged = new Map<string, RetrievedChunk>();
  for (const list of lists) {
    const seen = new Set<string>();
    list.slice(0, 40).forEach((hit, rank) => {
      const key = hitKey(hit);
      if (seen.has(key)) return;
      seen.add(key);
      const current = merged.get(key);
      const evidence = current?.evidence && hit.evidence
        ? { ...current.evidence, ...hit.evidence, fields: [...new Set([...current.evidence.fields, ...hit.evidence.fields])],
          tokens: [...new Set([...current.evidence.tokens, ...hit.evidence.tokens])] } : hit.evidence ?? current?.evidence;
      merged.set(key, { ...hit, evidence, score: (current?.score ?? 0) + 1 / (60 + rank + 1) });
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

/** Reserve the first position for an exact phrase or an unambiguous multi-term lead.
 * A singleton ballot adds one reciprocal rank, preserving the meaning of the final score. */
export function fuseLocalRanks(lexical: RetrievedChunk[], dense: RetrievedChunk[]): RetrievedChunk[] {
  const lead = lexical[0];
  const proof = lead?.evidence;
  const dominant = proof && !proof.expanded && proof.tokens.length >= 2 &&
    lead.score >= 2 * (lexical[1]?.score ?? MIN_RELEVANCE);
  if (!proof || (!proof.exact && !dominant)) return fuseRanks([lexical, dense]);
  return fuseRanks([lexical, dense, [{ ...lead, evidence: { ...proof, preferred: true } }]]);
}

async function sources(cwd: string, generic: boolean, scopes?: ScopeFilter) {
  const files: {scope: MemoryScope; file: string}[] = (scopes ?? ["project", "global"]).map((scope) => ({
    scope, file: scope === "global" ? globalMemoryPath() : projectMemoryPath(cwd),
  }));
  const skipped: MemoryScope[] = [];
  if (!scopes && !generic) {
    const shared = await libraries(cwd);
    files.push(...shared.files);
    if (shared.issues.length) skipped.push("library:");
  }
  const views = await Promise.all(files.map(async ({ scope, file }) => {
    try {
      const view = await loadSourceView(file, scope);
      if (!view) return null;
      const entries = await loadEntries(file);
      return { ...view, metadata: new Map(entries.map((m) => [m.parentId, m])) };
    } catch {
      // Unknown lifecycle state must not make archived entries active.
      skipped.push(scope);
      return null;
    }
  }));
  return { views: views.filter((view) => view !== null), skipped };
}

/** Refresh after both successful and failed inference. Never fall back to stale candidates. */
export async function rank(cwd: string, query: string, scopes?: ScopeFilter, automatic = false) {
  const generic = isGenericQuery(query);
  let { views, skipped } = await sources(cwd, automatic && generic, scopes);
  const vectors = new Map<string, Map<string, number[]>>();
  let vector: number[] | undefined;
  let semantic: SemanticStatus | undefined;
  if (views.length && !generic && !identifierQuery(query)) {
    const config = await loadRagConfig().catch(() => null);
    if (config) {
      semantic = { mode: config.mode, state: "pending", threshold: config.minSimilarity };
      for (const view of views) {
        if (view.index.scope.startsWith("library:")) continue;
        try {
          const stored = readVectors(view.index, modelKey(config));
          if (stored.size) vectors.set(view.file, stored);
        } catch { /* One broken cache should not disable lexical ranking. */ }
      }
      if (vectors.size) {
        vector = await embedQuery(config, query).catch(() => undefined);
        semantic.state = vector ? "used" : "failed";
        ({ views, skipped } = await sources(cwd, automatic && generic, scopes));
      }
    }
  }
  const metadata = new Map(views.map((view) => [view.file, view.metadata]));
  const items = views.flatMap(({ index }) => index.chunks.map((chunk) => ({ scope: index.scope, chunk })));
  const attach = (hit: RetrievedChunk): RetrievedChunk => ({ ...hit, meta: metadata.get(hit.sourcePath)?.get(hit.parentId) });
  const raw = scoreItems(items, query).map(attach);
  const lexical = raw.filter((h) => h.score >= MIN_RELEVANCE);
  const dense: RetrievedChunk[] = [];
  if (vector && semantic) {
    const check = automatic && semantic.mode === "local"
      ? new Map(lexical.map((hit) => [hitKey(hit), hit.evidence])) : undefined;
    for (const { scope, chunk } of items) {
      const stored = vectors.get(chunk.sourcePath)?.get(chunk.id);
      if (!stored || stored.length !== vector.length) continue;
      const score = stored.reduce((sum, value, i) => sum + value * vector![i], 0);
      if (score >= semantic.threshold) dense.push(attach({ ...toHit(scope, chunk), score,
        evidence: { similarity: score, fields: ["向量"], tokens: [] } }));
      else if (check) {
        const proof = check.get(hitKey(chunk));
        if (proof) proof.belowThreshold = score;
      }
    }
    dense.sort((a, b) => b.score - a.score);
    if (semantic.mode === "local") {
      // A cluster of near-duplicates must not fill the entire prompt with semantic guesses.
      if (automatic) dense.sort((a, b) => Number(!!a.meta && a.meta.state !== "active") - Number(!!b.meta && b.meta.state !== "active"));
      dense.splice(5);
    }
  }
  const ranked = !dense.length ? lexical :
    semantic?.mode === "local" ? fuseLocalRanks(lexical, dense) : fuseRanks([lexical, dense]);
  const present = new Set(ranked.map(hitKey));
  // RRF uses a bounded rank window. Explicit search may page beyond the window.
  if (dense.length) {
    for (const hit of [...lexical, ...dense]) {
      if (!present.has(hitKey(hit))) { ranked.push(hit); present.add(hitKey(hit)); }
    }
  }
  const weak = raw.filter((hit) => !present.has(hitKey(hit)));
  const overview = isGenericQuery(query) ? items.map(({ scope, chunk }) => attach({ ...toHit(scope, chunk), score: 0 })) : [];
  return { ranked, weak, overview, skipped, semantic, pending: items.filter(({ chunk }) => !chunk.enriched).length };
}
