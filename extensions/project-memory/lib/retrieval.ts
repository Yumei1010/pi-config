import { SECTION_TITLES, normalizeBullet, parseMemory, formatSize, sectionKeyOf } from "./document.ts";
import type { IndexedChunk, ScopeView } from "./indexing.ts";
import { loadScopeView, buildIndex, loadIndex } from "./indexing.ts";
import { readText } from "./files.ts";
import type { RetrievedChunk } from "./lexical.ts";
import { scoreItems, toHit } from "./lexical.ts";
import { loadRagConfig, modelKey, embedQuery } from "./embedding.ts";
import { readVectors } from "./store.ts";
const INJECT_CHAR_BUDGET = 2200;
const INJECT_MAX_ITEMS = 14;
const MIN_RELEVANCE = 1;
const COLD_START_PER_SECTION = 2;
const COLD_START_MAX_ITEMS = 10;
/** Generic prompts use a small overview; concrete misses remain empty. */
function coldStartChunks(
  scope: "global" | "project",
  chunks: readonly IndexedChunk[],
): RetrievedChunk[] {
  const bySection = new Map<string, RetrievedChunk[]>();
  for (const chunk of chunks) {
    const bucket = bySection.get(chunk.section) ?? [];
    bucket.push({ ...toHit(scope, chunk), score: 0 });
    bySection.set(chunk.section, bucket);
  }
  const picked: RetrievedChunk[] = [];
  for (const bucket of bySection.values()) {
    bucket.sort((left, right) => left.order - right.order);
    picked.push(...bucket.slice(0, COLD_START_PER_SECTION));
  }
  return picked.slice(0, COLD_START_MAX_ITEMS);
}

/** 把命中/冷启动条目渲染成一块要注入的 Markdown */
function renderRetrieved(query: string, hits: readonly RetrievedChunk[], omitted: number, cold: boolean): string {
  if (hits.length === 0) return "";
  const title = cold
    ? "## 记忆概览（按当前提问未检索到强相关条目，以下为各章节最新几条）"
    : `## 记忆检索结果（query: ${query.trim().slice(0, 80)}）`;

  const groups: Array<{ scope: "global" | "project"; line: string }> = [];
  for (const hit of hits) {
    const section = SECTION_TITLES[hit.section] ?? hit.section;
    const scope = hit.scope === "global" ? "全局" : "项目";
    const text = hit.text.replace(/\s+/g, " ").trim();
    groups.push({ scope: hit.scope, line: `- **${scope} · ${section}**：${text}\n  来源：${hit.sourcePath}:${hit.lineStart}-${hit.lineEnd} [${hit.id.slice(0, 12)}]` });
  }
  const projectLines = groups.filter((item) => item.scope === "project").map((item) => item.line);
  const globalLines = groups.filter((item) => item.scope === "global").map((item) => item.line);
  const body = [
    ...(projectLines.length > 0 ? ["### 项目记忆", ...projectLines] : []),
    ...(globalLines.length > 0 ? ["### 全局记忆（跨项目偏好/经验）", ...globalLines] : []),
  ];
  const tail =
    omitted > 0
      ? `\n未注入 ${omitted} 条相关度较低的条目：需要更多时用 project_memory operation=search query=… 检索，或用 operation=read section=<章节> 展开。`
      : "";
  return [title, ...body].join("\n") + tail;
}

/** 单章节读取（避免 read 把 20KB 文件整个塞回上下文） */
export function readSection(md: string, section: string): string {
  const { sections } = parseMemory(md);
  const wanted = sections.find((item) => item.key === section) ?? sections.find((item) => item.key === sectionKeyOf(section));
  if (!wanted) {
    const names = sections.map((item) => item.key).join(" / ") || "（无）";
    return `没有章节 "${section}"。现有章节：${names}`;
  }
  return `${SECTION_TITLES[wanted.key] ?? wanted.title}（${formatSize(wanted.body.length)}）\n\n${wanted.body.trim()}`;
}

interface RetrievalResult {
  block: string;
  hits: RetrievedChunk[];
  pending: number;
  cold: boolean;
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
      const key = `${hit.sourcePath}:${hit.id}`;
      if (seen.has(key)) return;
      seen.add(key);
      const current = merged.get(key);
      merged.set(key, { ...hit, score: (current?.score ?? 0) + 1 / (60 + rank + 1) });
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
}

async function rankViews(views: ScopeView[], query: string): Promise<RetrievedChunk[]> {
  const lexicalFor = () => scoreItems(views.flatMap((view) => view.index.chunks.map((chunk) => ({ scope: view.index.scope, chunk }))), query)
    .filter((hit) => hit.score >= MIN_RELEVANCE);
  let lexical = lexicalFor();
  if (isGenericQuery(query)) return lexical;
  try {
    const config = await loadRagConfig();
    if (!config) return lexical;
    const candidates = views.map((view) => ({ view, vectors: readVectors(view.index, modelKey(config)) }));
    if (!candidates.some((item) => item.vectors.size)) return lexical;
    const vector = await embedQuery(config, query);
    // Network waits can span a rewrite/clear. Recheck current source before returning any hit.
    for (const view of views) {
      const md = await readText(view.file);
      if (md !== view.md) {
        view.md = md;
        view.index = buildIndex(view.index.scope, view.file, md, await loadIndex(view.file));
      }
    }
    lexical = lexicalFor();
    const dense: RetrievedChunk[] = [];
    for (const { view, vectors } of candidates) {
      for (const chunk of view.index.chunks) {
        const stored = vectors.get(chunk.id);
        if (!stored || stored.length !== vector.length) continue;
        const score = stored.reduce((sum, value, i) => sum + value * vector[i], 0);
        if (score >= config.minSimilarity) dense.push({ ...toHit(view.index.scope, chunk), score });
      }
    }
    dense.sort((a, b) => b.score - a.score);
    return dense.length ? fuseRanks([lexical, dense]) : lexical;
  } catch { return lexical; }
}

export async function searchMemories(cwd: string, query: string, scopes: Array<"project" | "global"> = ["project", "global"]): Promise<RetrievedChunk[]> {
  const views = (await Promise.all(scopes.map((scope) => loadScopeView(cwd, scope)))).filter((view): view is ScopeView => view !== null);
  return (await rankViews(views, query)).slice(0, 12);
}

/** 按提问检索两级记忆，并把选中条目限在总字符预算内 */
export async function retrieveMemories(cwd: string, query: string, maxItems = INJECT_MAX_ITEMS): Promise<RetrievalResult> {
  const views = await Promise.all([loadScopeView(cwd, "project"), loadScopeView(cwd, "global")]);
  const available = views.filter((view): view is ScopeView => view !== null);
  if (available.length === 0) return { block: "", hits: [], pending: 0, cold: false };

  const pending = available.reduce(
    (sum, view) => sum + view.index.chunks.filter((chunk) => !chunk.enriched).length,
    0,
  );

  const strong = await rankViews(available, query);
  // 极短/泛提问（“继续”“ok”“下一步”）除了可能存在的命中，再补上每节最新条目，避免新会话看不见全局状态
  const genericQuery = isGenericQuery(query);
  const cold = strong.length === 0;
  const fallback = genericQuery ? available.flatMap((view) => coldStartChunks(view.index.scope, view.index.chunks)) : [];
  const pool = cold ? fallback : [...strong, ...fallback];

  const hits: RetrievedChunk[] = [];
  const seenText = new Set<string>();
  let used = 0;
  for (const hit of pool) {
    const key = `${hit.scope}:${normalizeBullet(hit.text)}`;
    if (seenText.has(key)) continue;
    const cost = hit.text.length + hit.sourcePath.length + 100;
    if (hits.length >= maxItems || used + cost > INJECT_CHAR_BUDGET ||
        hits.filter((item) => item.parentId === hit.parentId && item.scope === hit.scope).length >= 2) continue;
    seenText.add(key);
    hits.push(hit);
    used += cost;
  }

  let omitted = Math.max(0, pool.length - hits.length);
  while (hits.length && renderRetrieved(query, hits, omitted, cold).length > INJECT_CHAR_BUDGET) { hits.pop(); omitted++; }
  return { block: renderRetrieved(query, hits, omitted, cold), hits, pending, cold };
}
