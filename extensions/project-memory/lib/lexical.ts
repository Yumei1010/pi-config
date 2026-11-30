import { SECTION_TITLES } from "./document.ts";
import type { IndexedChunk } from "./indexing.ts";
/** 停用词：只去纯功能词，不碰业务词 */
const STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "and", "or", "is", "are", "was", "were", "be", "been", "in", "on",
  "for", "with", "this", "that", "it", "as", "at", "by", "from", "i", "you", "we", "do", "does", "did",
  "的", "了", "是", "在", "和", "与", "或", "请", "帮", "把", "这", "那", "个", "有", "就", "也", "都", "要",
  "会", "不", "吗", "呢", "吧", "啊", "我", "你", "他", "她", "它", "们", "一下", "一个", "可以", "如何",
]);

/** 分词：拉丁词整词 + 中文单字与 bigram（无分词器时的通用做法） */
function tokenize(input: string): string[] {
  const tokens: string[] = [];
  for (const match of input.toLowerCase().matchAll(/[a-z0-9_.#/@-]{2,}|[\u4e00-\u9fff]+/g)) {
    const piece = match[0];
    if (/^[a-z0-9_.#/@-]+$/.test(piece)) {
      if (piece.length > 1 && !STOPWORDS.has(piece)) tokens.push(piece);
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

export interface RetrievedChunk {
  id: string;
  parentId: string;
  sourcePath: string;
  lineStart: number;
  lineEnd: number;
  scope: "global" | "project";
  section: string;
  text: string;
  score: number;
  order: number;
  summary: string;
}

/** BM25 打分：原文 ×3、关键词 ×2、摘要 ×2、章节名 ×1；短语命中与新鲜度加权。
 *  IDF 必须在同一语料（两级记忆合在一起）上算，否则小语料（全局 7 条）的分数会被虚假抬高。
 */
export function scoreItems(items: ReadonlyArray<{ scope: "global" | "project"; chunk: IndexedChunk }>, query: string): RetrievedChunk[] {
  const queryTokens = [...new Set(tokenize(query))].slice(0, 96);
  if (queryTokens.length === 0 || items.length === 0) return [];

  const docs = items.map(({ scope, chunk }) => {
    const counts = new Map<string, number>();
    const add = (tokens: readonly string[], weight: number) => {
      for (const token of tokens) counts.set(token, (counts.get(token) ?? 0) + weight);
    };
    add(tokenize(chunk.text), 3);
    if (chunk.kw.length > 0) add(tokenize(chunk.kw.join(" ")), 2);
    if (chunk.summary) add(tokenize(chunk.summary), 2);
    add(tokenize(SECTION_TITLES[chunk.section] ?? chunk.section), 1);
    let length = 0;
    for (const value of counts.values()) length += value;
    return { scope, chunk, counts, length: length || 1 };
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
  const ranked: RetrievedChunk[] = docs.map(({ scope, chunk, counts, length }) => {
    const base = toHit(scope, chunk);
    let score = 0;
    for (const token of queryTokens) {
      const tf = counts.get(token) ?? 0;
      if (tf === 0) continue;
      const n = df.get(token) ?? 0;
      const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (length / avgLength))));
    }
    if (score === 0) return { ...base, score: 0 };
    // 整段短语命中：中文长句只靠 bigram 容易漏
    if (phrase.length >= 4) {
      const haystack = `${chunk.text} ${chunk.summary} ${chunk.kw.join(" ")}`.toLowerCase();
      if (haystack.includes(phrase)) score += 3;
    }
    // 新鲜度：同章节内越靠前越新
    score *= 1 + 0.12 / (1 + chunk.order);
    return { ...base, score };
  });

  return ranked.filter((item) => item.score > 0).sort((left, right) => right.score - left.score);
}

/** 单级语料打分（供工具 search 用） */
export function scoreChunks(
  scope: "global" | "project",
  query: string,
  chunks: readonly IndexedChunk[],
): RetrievedChunk[] {
  return scoreItems(chunks.map((chunk) => ({ scope, chunk })), query);
}

export function toHit(scope: "global" | "project", chunk: IndexedChunk): Omit<RetrievedChunk, "score"> {
  return { scope, id: chunk.id, parentId: chunk.parentId, sourcePath: chunk.sourcePath,
    lineStart: chunk.lineStart, lineEnd: chunk.lineEnd, section: chunk.section,
    text: chunk.text, order: chunk.order, summary: chunk.summary };
}
