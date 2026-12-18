import { SECTION_TITLES, hashText } from "./document.ts";
import type { EntryMeta } from "./entries.ts";
import type { IndexedChunk, MemoryScope } from "./indexing.ts";
/** 停用词：只去纯功能词，不碰业务词 */
const STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "and", "or", "is", "are", "was", "were", "be", "been", "in", "on",
  "for", "with", "this", "that", "it", "as", "at", "by", "from", "i", "you", "we", "do", "does", "did",
  "的", "了", "是", "在", "和", "与", "或", "请", "帮", "把", "这", "那", "个", "有", "就", "也", "都", "要",
  "会", "不", "吗", "呢", "吧", "啊", "我", "你", "他", "她", "它", "们", "一下", "一个", "可以", "如何",
]);

// Keep explicit lookups for these words. A question about another subject needs stronger evidence.
const QUESTION_WORDS = new Set([
  "请问", "能否", "不能", "是否", "怎么", "什么", "为何", "哪些", "为什", "有没", "没有",
  "what", "how", "why", "when", "which", "where", "who", "can", "could", "would", "should", "will",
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
  /** A measured local score below the retrieval cutoff. It contributes no RRF vote. */
  belowThreshold?: number;
  fields: string[];
  exact?: boolean;
  expanded?: boolean;
  preferred?: boolean;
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
const FIELDS = ["原文", "关键词", "摘要", "章节"];
const WEIGHTS = [3, 2, 2, 1];

interface Posting { position: number; tf: number; fields: number; }
interface TermIndex {
  postings: Map<string, Posting[]>;
  lengths: number[];
  avgLength: number;
}

function indexTerms(items: Corpus, expanded: boolean): TermIndex {
  const postings = new Map<string, Posting[]>();
  const lengths = items.map(({ chunk }, position) => {
    let length = 0;
    const values = [chunk.text, chunk.kw.join(" "), chunk.summary, SECTION_TITLES[chunk.section] ?? chunk.section];
    for (const [field, value] of values.entries()) {
      if (!value) continue;
      for (const term of tokenize(value, expanded)) {
        const list = postings.get(term) ?? [];
        if (!list.length) postings.set(term, list);
        let row = list.at(-1);
        if (row?.position !== position) {
          row = { position, tf: 0, fields: 0 };
          list.push(row);
        }
        row.tf += WEIGHTS[field];
        row.fields |= 1 << field;
        length += WEIGHTS[field];
      }
    }
    return length || 1;
  });
  return { postings, lengths, avgLength: lengths.reduce((a, b) => a + b, 0) / items.length };
}

// Retain one bounded vocabulary, never hits, locations, entry states or query results.
// Keywords can change without a Markdown edit. A source hash alone cannot identify the corpus.
interface Vocabulary { key: string; primary?: TermIndex; expanded?: TermIndex; }
let cached: Vocabulary | undefined;
export function clearLexicalCache(): void { cached = undefined; }

function vocabulary(items: Corpus): Vocabulary {
  let size = 0;
  for (const { chunk: c } of items) {
    size += c.text.length + c.section.length + c.summary.length + c.kw.join(" ").length + 16;
    if (size > 256_000) {
      clearLexicalCache();
      return { key: "" };
    }
  }
  const key = hashText(JSON.stringify(items.map(({ chunk: c }) => [c.text, c.kw, c.summary, c.section])));
  if (cached?.key !== key) cached = { key };
  return cached;
}

function scorePass(items: Corpus, query: string, expanded: boolean, vocab: Vocabulary): RetrievedChunk[] {
  const all = [...new Set(tokenize(query, expanded))].slice(0, 96);
  if (!all.length) return [];
  const specific = all.filter((term) => !QUESTION_WORDS.has(term));
  const queryTokens = specific.length ? specific : all;
  const slot = expanded ? "expanded" : "primary";
  const { postings, lengths, avgLength } = vocab[slot] ??= indexTerms(items, expanded);
  const matches = new Map<number, { score: number; fields: number; tokens: string[] }>();
  const k1 = 1.2;
  const b = 0.75;
  for (const token of queryTokens) {
    const rows = postings.get(token);
    if (!rows) continue;
    const idf = Math.log(1 + (items.length - rows.length + 0.5) / (rows.length + 0.5));
    for (const { position, fields, tf } of rows) {
      const match = matches.get(position) ?? { score: 0, fields: 0, tokens: [] };
      match.score += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (lengths[position] / avgLength))));
      match.fields |= fields;
      match.tokens.push(token);
      matches.set(position, match);
    }
  }
  const phrase = query.toLowerCase().replace(/\s+/g, " ").trim();
  const ranked: RetrievedChunk[] = [];
  // Resolve ties in original source order, independent of which query token matched first.
  for (const [position, { scope, chunk }] of items.entries()) {
    const match = matches.get(position);
    if (!match) continue;
    const fields = FIELDS.filter((_, index) => match.fields & (1 << index));
    const exact = phrase.length >= 2 && [chunk.text, ...chunk.kw, chunk.summary]
      .some((s) => s.toLowerCase().replace(/\s+/g, " ").includes(phrase));
    const score = (match.score + (exact ? 3 : 0)) * (1 + 0.12 / (1 + chunk.order));
    ranked.push({ ...toHit(scope, chunk), score,
      evidence: { bm25: score, exact, expanded, fields, tokens: match.tokens } });
  }
  return ranked.sort((left, right) => right.score - left.score);
}
/** An isolated code or file identifier has stronger evidence than one shared prefix or extension. */
export function identifierQuery(query: string) {
  const q = query.trim();
  return /^[a-z0-9_.#+/@-]+$/i.test(q) && /[_.#+/@-]|[a-z][A-Z]/.test(q);
}

/** Expanding identifiers changes IDF even for unrelated words. Keep exact-token ranking intact
 * and fill remaining results from a separate component pass. */
export function scoreItems(items: Corpus, query: string): RetrievedChunk[] {
  if (!items.length) { clearLexicalCache(); return []; }
  const vocab = vocabulary(items);
  const primary = scorePass(items, query, false, vocab);
  if (!/[a-z0-9]/i.test(query)) return primary;
  const key = (hit: RetrievedChunk) => hit.sourcePath + ":" + hit.id;
  const existing = new Set(primary.map(key));
  const additional = scorePass(items, query, true, vocab).filter((hit) => !existing.has(key(hit)));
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
