import { SECTION_TITLES } from "./document.ts";
import type { EntryMeta } from "./entries.ts";
import type { IndexedChunk, MemoryScope } from "./indexing.ts";
/** 停用词：只去纯功能词，不碰业务词 */
const STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "and", "or", "is", "are", "was", "were", "be", "been", "in", "on",
  "for", "with", "this", "that", "it", "as", "at", "by", "from", "i", "you", "we", "do", "does", "did",
  "的", "了", "是", "在", "和", "与", "或", "请", "帮", "把", "这", "那", "个", "有", "就", "也", "都", "要",
  "会", "不", "吗", "呢", "吧", "啊", "我", "你", "他", "她", "它", "们", "一下", "一个", "可以", "如何",
]);

/** 分词：拉丁词整词 + 中文单字与 bigram（无分词器时的通用做法） */
export function tokenize(input: string, expand = true): string[] {
  const tokens: string[] = [];
  for (const match of input.matchAll(/[a-z0-9_.#+/@-]{2,}|[\u4e00-\u9fff]+/gi)) {
    const piece = match[0].toLowerCase();
    if (/^[a-z0-9_.#+/@-]+$/.test(piece)) {
      // Keep the full identifier. Also index path components, snake_case and camelCase words.
      if (!/[a-z0-9]/.test(piece)) continue;
      if (!expand) {
        if (!STOPWORDS.has(piece)) tokens.push(piece);
        continue;
      }
      const components = match[0].split(/[^a-zA-Z0-9]+/);
      const parts = components.flatMap((s) => [s, ...s.split(/(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/g)]);
      for (const word of new Set([piece, ...parts.map((p) => p.toLowerCase())])) {
        if (word.length > 1 && !STOPWORDS.has(word)) tokens.push(word);
      }
      continue;
    }
    if (piece.length === 1) {
      if (!STOPWORDS.has(piece)) tokens.push(piece);
      continue;
    }
    for (let i = 0; i < piece.length - 1; i++) {
      const bigram = piece.slice(i, i + 2);
      if (!STOPWORDS.has(bigram)) tokens.push(bigram);
    }
  }
  return tokens;
}

export interface Evidence {
  bm25?: number;
  similarity?: number;
  fields: string[];
  exact?: boolean;
  expanded?: boolean;
  tokens: string[];
}

export interface RetrievedChunk {
  meta?: EntryMeta;
  evidence?: Evidence;
  id: string;
  parentId: string;
  sourcePath: string;
  lineStart: number;
  lineEnd: number;
  scope: MemoryScope;
  section: string;
  text: string;
  score: number;
  order: number;
  summary: string;
}

/** BM25 打分：原文 ×3、关键词 ×2、摘要 ×2、章节名 ×1；短语命中与新鲜度加权。
 *  IDF 必须在同一语料（两级记忆合在一起）上算，否则小语料（全局 7 条）的分数会被虚假抬高。
 */
type Corpus = ReadonlyArray<{ scope: MemoryScope; chunk: IndexedChunk }>;
function scorePass(items: Corpus, query: string, expanded: boolean): RetrievedChunk[] {
  const terms = (text: string) => tokenize(text, expanded);
  const queryTokens = [...new Set(terms(query))].slice(0, 96);
  if (queryTokens.length === 0 || items.length === 0) return [];

  const wanted = new Set(queryTokens);
  const docs = items.map(({ scope, chunk }) => {
    const counts = new Map<string, number>();
    const fields: string[] = [];
    const add = (tokens: readonly string[], weight: number, field: string) => {
      if (tokens.some((t) => wanted.has(t))) fields.push(field);
      for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + weight);
    };
    add(terms(chunk.text), 3, "原文");
    if (chunk.kw.length > 0) add(terms(chunk.kw.join(" ")), 2, "关键词");
    if (chunk.summary) add(terms(chunk.summary), 2, "摘要");
    add(terms(SECTION_TITLES[chunk.section] ?? chunk.section), 1, "章节");
    let length = 0;
    for (const value of counts.values()) length += value;
    return { scope, chunk, counts, fields, length: length || 1 };
  });

  const total = docs.length;
  const avgLength = docs.reduce((sum, doc) => sum + doc.length, 0) / total || 1;
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const token of queryTokens) if (doc.counts.has(token)) df.set(token, (df.get(token) ?? 0) + 1);
  }

  const k1 = 1.2;
  const b = 0.75;
  const phrase = query.toLowerCase().replace(/\s+/g, " ").trim();
  const ranked: RetrievedChunk[] = docs.map(({ scope, chunk, counts, fields, length }) => {
    const base = toHit(scope, chunk);
    let score = 0;
    for (const token of queryTokens) {
      const tf = counts.get(token) ?? 0;
      if (tf === 0) continue;
      const n = df.get(token) ?? 0;
      const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (length / avgLength))));
    }
    // Exact words and short Chinese phrases must survive a small corpus' low IDF.
    const source = [chunk.text, ...chunk.kw, chunk.summary];
    const exact = phrase.length >= 2 && source.some((s) => s.toLowerCase().replace(/\s+/g, " ").includes(phrase));
    if (exact && score > 0) score += 3;
    // 新鲜度：同章节内越靠前越新
    score *= 1 + 0.12 / (1 + chunk.order);
    return { ...base, score, evidence: { bm25: score, exact, expanded, fields, tokens: queryTokens.filter((t) => counts.has(t)) } };
  });

  return ranked.filter((item) => item.score > 0).sort((left, right) => right.score - left.score);
}

/** An isolated code or file identifier has stronger evidence than one shared prefix or extension. */
export function identifierQuery(query: string) {
  const q = query.trim();
  return /^[a-z0-9_.#+/@-]+$/i.test(q) && /[_.#+/@-]|[a-z][A-Z]/.test(q);
}

/** Expanding identifiers changes IDF even for unrelated words. Keep exact-token ranking intact
 * and fill remaining results from a separate component pass. */
export function scoreItems(items: Corpus, query: string): RetrievedChunk[] {
  const primary = scorePass(items, query, false);
  if (!/[a-z0-9]/i.test(query)) return primary;
  const key = (hit: RetrievedChunk) => hit.sourcePath + ":" + hit.id;
  const existing = new Set(primary.map(key));
  const additional = scorePass(items, query, true).filter((hit) => !existing.has(key(hit)));
  if (identifierQuery(query)) return [...primary, ...additional.filter((hit) => hit.evidence?.exact)];
  return [...primary, ...additional];
}

/** 单级语料打分（供工具 search 用） */
export function scoreChunks(
  scope: MemoryScope,
  query: string,
  chunks: readonly IndexedChunk[],
): RetrievedChunk[] {
  return scoreItems(chunks.map((chunk) => ({ scope, chunk })), query);
}

export function toHit(scope: MemoryScope, chunk: IndexedChunk): Omit<RetrievedChunk, "score"> {
  return { scope, id: chunk.id, parentId: chunk.parentId, sourcePath: chunk.sourcePath,
    lineStart: chunk.lineStart, lineEnd: chunk.lineEnd, section: chunk.section,
    text: chunk.text, order: chunk.order, summary: chunk.summary };
}
