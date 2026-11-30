/**
 * Project Memory v3.0 — 两级记忆知识库（全局 + 项目）+ 条目级检索（RAG）+ GitHub 私有仓库云同步
 *
 * 解决"上下文用满被迫新开会话，新会话要重新熟悉项目"的问题：
 * - 全局记忆：~/.pi/agent/memory.md（跨项目：偏好 / 经验 / 习惯）
 * - 项目记忆：.pi/memory.md（项目内多会话共享：目标 / 进度 / 决策 / 待办）
 * - 三重自动维护：
 *   1. 上下文 ≥80% 时自动触发一次记忆保存（无需手动 /memory save）
 *   2. 自动跟踪 edit/write 修改的文件，记录到 .pi/changes.json
 *   3. LLM 在完成里程碑时自主调用 project_memory 工具
 * - 每次请求按当前提问**检索注入**：条目级索引（BM25 + LLM 生成的关键词/摘要）按相关性
 *   选取条目，作为一条消息注入（不改 system prompt，保住 prompt 缓存）；无命中时退化为
 *   「每节最新几条」的冷启动摘要。旧的按章节预算整段注入已移除（见 git 历史）
 *
 * 云同步（一个私有仓库存所有项目记忆）：
 * - 仓库布局：global.md + projects/<项目名>/memory.md
 * - 本地工作区：~/.pi/agent/memory-cloud/
 * - /memory cloud set <URL> · push · pull · status · on(自动推送) · off
 * - 私有仓库需已配置 git 凭据/代理（继承 git 全局配置）
 *
 * 用法：
 *   /memory              查看项目记忆
 *   /memory global       查看全局记忆
 *   /memory save         让 AI 生成/更新记忆快照
 *   /memory clear        清空项目记忆
 *   /memory clear-global 清空全局记忆
 *   /memory cloud …      云同步子命令
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, getAgentDir, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const PROJECT_MEMORY_FILE = "memory.md";
const GLOBAL_MEMORY_FILE = "memory.md";
const CHANGES_FILE = "changes.json";

/**
 * 检索注入参数（v3：不再按章节预算整段注入）。
 *
 * 旧方案是「按章节上限切行」，progress 长到 9KB 时 todos/decisions/notes 永远进不了上下文。
 * 现在把记忆拆成条目级检索单元，按当前提问打分取 top-k，预算只限制总量。
 */

/** 单次注入的总字符预算（项目 + 全局合计） */
const INJECT_CHAR_BUDGET = 2200;
/** 单次注入最多条数 */
const INJECT_MAX_ITEMS = 14;
/** 命中分数低于该值视为「没检索到」→ 退化为冷启动摘要 */
const MIN_RELEVANCE = 1.0;
/** 冷启动摘要：每个章节最多取几条最新条目 */
const COLD_START_PER_SECTION = 2;
/** 冷启动摘要最多条数 */
const COLD_START_MAX_ITEMS = 10;
/** 索引文件名（与记忆文件同目录，缓存 LLM 语义索引） */
const INDEX_FILE = "memory.index.json";
/** 索引格式版本 */
const INDEX_VERSION = 3;
/** 一次语义索引请求最多处理多少条 */
const ENRICH_BATCH = 40;
/** 送去生成关键词/摘要的单条文本截断长度 */
const ENRICH_TEXT_LIMIT = 300;
/** 语义索引请求超时 */
const ENRICH_TIMEOUT_MS = 90_000;

/** 记忆文件超过这个大小就在 /memory 与注入尾部提醒压缩 */
const MEMORY_SIZE_WARN = 12_000;

/** 最近修改文件记录上限 */
const MAX_CHANGES = 20;

/** 自动保存阈值：上下文使用率达到该值时自动触发记忆保存 */
const AUTO_SAVE_THRESHOLD = 80;
/** 临界警告阈值 */
const CRITICAL_THRESHOLD = 95;

/** 云端记忆仓库配置文件名（位于 agentDir） */
const CLOUD_CONFIG_FILE = "memory-cloud.json";
/** 云端仓库本地工作区目录名（位于 agentDir） */
const CLOUD_DIR = "memory-cloud";
/** 自动推送节流（毫秒） */
const AUTO_SYNC_THROTTLE_MS = 60_000;

interface CloudConfig {
  repoUrl: string;
  autoSync: boolean;
}

const SECTIONS = [
  "goal",
  "progress",
  "completed",
  "decisions",
  "todos",
  "files",
  "notes",
] as const;

/** section 英文名 -> 中文标题 */
const SECTION_TITLES: Record<string, string> = {
  goal: "目标",
  progress: "当前任务",
  completed: "已完成",
  decisions: "决策",
  todos: "待办",
  files: "关键文件",
  notes: "备注",
};

const MEMORY_TEMPLATE = `# 项目记忆

## 目标 (goal)
- 项目要达成的核心目标

## 当前任务 (progress)
- 正在进行中的任务、当前进度、遇到的问题

## 已完成 (completed)
- 已完成的阶段性事项（按时间倒序）

## 决策 (decisions)
- 重要的技术选型和设计决策（附原因）

## 待办 (todos)
- 下一步要做的事

## 关键文件 (files)
- 项目中的重要文件及其作用

## 备注 (notes)
- 其他需要记住的信息`;

interface ChangeRecord {
  path: string;
  tool: string;
  timestamp: number;
}

function globalMemoryPath(): string {
  return join(getAgentDir(), GLOBAL_MEMORY_FILE);
}

function projectMemoryPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, PROJECT_MEMORY_FILE);
}

function changesPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, CHANGES_FILE);
}

// 文件读取缓存：避免每轮 before_agent_start 重复读文件（5s TTL）
const readCache = new Map<string, { at: number; value: string }>();
const READ_CACHE_TTL_MS = 5_000;

async function readText(file: string): Promise<string> {
  const cached = readCache.get(file);
  if (cached && Date.now() - cached.at < READ_CACHE_TTL_MS) {
    return cached.value;
  }
  let value = "";
  try {
    value = await readFile(file, "utf-8");
  } catch {
    value = "";
  }
  readCache.set(file, { at: Date.now(), value });
  return value;
}

async function writeText(file: string, content: string): Promise<void> {
  const dir = join(file, "..");
  await mkdir(dir, { recursive: true });
  await writeFile(file, content, "utf-8");
  // 写入后使缓存失效，下次读取拿到最新内容
  readCache.delete(file);
}

async function readChanges(cwd: string): Promise<ChangeRecord[]> {
  try {
    const parsed = JSON.parse(await readText(changesPath(cwd)));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

async function writeChanges(cwd: string, changes: ChangeRecord[]): Promise<void> {
  await writeText(changesPath(cwd), JSON.stringify(changes.slice(0, MAX_CHANGES), null, 2));
}

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 把内容规范化成可比对的条目（去前缀 - *、压缩空白、小写） */
function normalizeBullet(line: string): string {
  return line.replace(/^[-*\s]+/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** 在指定 section 下追加要点；section 不存在则创建；已有的相同条目自动跳过 */
export function appendToSection(md: string, section: string, content: string): { text: string; added: number; skipped: number } {
  const title = SECTION_TITLES[section] ?? section;
  // 匹配小节标题行，例如 "## 备注 (notes)" / "## 目标 (goal)" / "## 备注"。
  // 注意：不能用 \b 收尾——JS 的 \b 基于 ASCII 词字符，中文标题（备注/目标…）
  // 后面永远不构成边界；一旦匹配失败，每次 append 都会新建一个同名小节
  // （曾把全局记忆叠成 6 个「## 备注 (notes)」）。改用「行尾 + 可选括号注解」的写法。
  const heading = `^##\\s*(?:${escapeRegExp(title)}|${escapeRegExp(section)})(?:\\s*\\([^)]*\\))?\\s*$`;
  const bulletPattern = new RegExp(heading, "m");
  const bullets = content
    .split("\n")
    .map((l) => l.replace(/^[-*\s]+/, "").trim())
    .filter(Boolean);

  const match = md.match(bulletPattern);

  // 同一章节里已有相同条目就不再添加（模型反复 append 同一件事是常见现象）
  const existing = new Set<string>();
  if (match && match.index !== undefined) {
    const rest = md.slice(match.index + match[0].length);
    const body = rest.split(/^##\s+/m)[0] ?? "";
    for (const line of body.split("\n")) {
      if (line.trim().startsWith("-")) existing.add(normalizeBullet(line));
    }
  }
  const unique = bullets.filter((bullet) => !existing.has(normalizeBullet(bullet)));
  const skipped = bullets.length - unique.length;
  if (unique.length === 0) return { text: md, added: 0, skipped };

  const inserted = unique.map((b) => `- ${b}`).join("\n");
  if (match && match.index !== undefined) {
    const insertAt = match.index + match[0].length;
    const before = md.slice(0, insertAt);
    const after = md.slice(insertAt);
    const padding = after.startsWith("\n") ? "" : "\n";
    return {
      text:
        before +
        padding +
        "\n" +
        inserted +
        (after.replace(/^\n+/, "") ? "\n\n" + after.replace(/^\n+/, "") : "\n"),
      added: unique.length,
      skipped,
    };
  }

  return {
    text: md.trimEnd() + `\n\n## ${title} (${section})\n` + inserted + "\n",
    added: unique.length,
    skipped,
  };
}

// ── 记忆解析与分段注入 ──────────────────────────────────────────

interface MemorySection {
  key: string;
  title: string;
  body: string;
}

const SECTION_KEY_BY_HEADING = (() => {
  const map = new Map<string, string>();
  for (const [key, title] of Object.entries(SECTION_TITLES)) {
    map.set(title, key);
    map.set(key, key);
  }
  return map;
})();

/** "目标 (goal)" / "goal" / "备注" → 归一的章节名 */
function sectionKeyOf(heading: string): string {
  const trimmed = heading.trim();
  const paren = /\(([^)]+)\)\s*$/.exec(trimmed);
  const inner = paren?.[1]?.trim();
  if (inner && SECTION_KEY_BY_HEADING.has(inner)) return SECTION_KEY_BY_HEADING.get(inner) as string;
  const direct = SECTION_KEY_BY_HEADING.get(trimmed);
  if (direct) return direct;
  return (inner ?? trimmed).toLowerCase();
}

/** 按 `## ` 标题拆分记忆文件；首个标题前的导语当 preamble */
export function parseMemory(md: string): { preamble: string; sections: MemorySection[] } {
  const lines = md.split(/\r?\n/);
  const sections: MemorySection[] = [];
  const preambleLines: string[] = [];
  let current: MemorySection | undefined;

  for (const line of lines) {
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      current = { key: sectionKeyOf(heading[1]), title: heading[1].trim(), body: "" };
      sections.push(current);
      continue;
    }
    if (current) current.body += `${line}\n`;
    else preambleLines.push(line);
  }

  return { preamble: preambleLines.join("\n").trim(), sections };
}

/** 去空行后的有效内容行（保留缩进与子列表） */
function sectionLines(body: string): string[] {
  return body
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
}

function formatSize(chars: number): string {
  return chars >= 1024 ? `${(chars / 1024).toFixed(1)}KB` : `${chars} 字符`;
}

// ── 条目级索引与检索（RAG） ────────────────────────────────────

/** 一条记忆条目（bullet / 独立段落）= 一个检索单元 */
interface IndexedChunk {
  id: string;
  section: string;
  text: string;
  /** LLM 生成的关键词（语义索引，提升召回） */
  kw: string[];
  /** LLM 生成的一句话摘要 */
  summary: string;
  /** 章节内位置：越小越新（append 把新条目插在章节开头） */
  order: number;
  enriched: boolean;
}

interface MemoryIndex {
  version: number;
  scope: "global" | "project";
  sourcePath: string;
  sourceHash: string;
  enrichedBy?: string;
  updatedAt: number;
  chunks: IndexedChunk[];
}

/** 稳定短 hash（FNV-1a），用于条目 id 与内容比对 */
function hashText(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${hash.toString(36)}-${text.length.toString(36)}`;
}

function indexFilePath(memoryFile: string): string {
  return join(dirname(memoryFile), INDEX_FILE);
}

/** 把记忆 Markdown 拆成条目：每行一条（去 bullet 前缀），保留所属章节与章内位置 */
export function extractChunks(md: string): Array<{ section: string; text: string; order: number }> {
  const { preamble, sections } = parseMemory(md);
  const out: Array<{ section: string; text: string; order: number }> = [];
  const pushBody = (section: string, body: string) => {
    let order = 0;
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#") || line.startsWith("```")) continue;
      const text = line.replace(/^[-*+]\s+/, "").replace(/^\[\s?\]\s*/, "").trim();
      if (text.length < 2) continue;
      out.push({ section, text, order: order++ });
    }
  };
  if (preamble.trim()) pushBody("summary", preamble);
  for (const section of sections) pushBody(section.key, section.body);
  return out;
}

/** 根据当前 Markdown 重建索引；已有的关键词/摘要按条目 id 复用 */
export function buildIndex(
  scope: "global" | "project",
  memoryFile: string,
  md: string,
  previous: MemoryIndex | null,
): MemoryIndex {
  const prevById = new Map((previous?.chunks ?? []).map((chunk) => [chunk.id, chunk]));
  const seen = new Set<string>();
  const chunks: IndexedChunk[] = [];
  for (const item of extractChunks(md)) {
    const id = hashText(`${scope}:${item.section}:${normalizeBullet(item.text)}`);
    if (seen.has(id)) continue;
    seen.add(id);
    const prev = prevById.get(id);
    chunks.push({
      id,
      section: item.section,
      text: item.text,
      kw: prev?.kw ?? [],
      summary: prev?.summary ?? "",
      order: item.order,
      enriched: prev?.enriched ?? false,
    });
  }
  return {
    version: INDEX_VERSION,
    scope,
    sourcePath: memoryFile,
    sourceHash: hashText(md),
    enrichedBy: previous?.enrichedBy,
    updatedAt: Date.now(),
    chunks,
  };
}

async function loadIndex(memoryFile: string): Promise<MemoryIndex | null> {
  try {
    const parsed = JSON.parse(await readText(indexFilePath(memoryFile))) as MemoryIndex;
    if (parsed?.version === INDEX_VERSION && Array.isArray(parsed.chunks)) return parsed;
  } catch { /* 索引缺失/损坏都按重建处理 */ }
  return null;
}

async function saveIndex(memoryFile: string, index: MemoryIndex): Promise<void> {
  await withFileMutationQueue(indexFilePath(memoryFile), async () => {
    await writeText(indexFilePath(memoryFile), JSON.stringify({ ...index, updatedAt: Date.now() }));
  });
}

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

interface RetrievedChunk {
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
    const base = { scope, section: chunk.section, text: chunk.text, order: chunk.order, summary: chunk.summary };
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

/** 冷启动：提问太短或完全没命中时，每个章节给最新几条，保证新会话仍有全局视野 */
function coldStartChunks(
  scope: "global" | "project",
  chunks: readonly IndexedChunk[],
): RetrievedChunk[] {
  const bySection = new Map<string, RetrievedChunk[]>();
  for (const chunk of chunks) {
    const bucket = bySection.get(chunk.section) ?? [];
    bucket.push({ scope, section: chunk.section, text: chunk.text, score: 0, order: chunk.order, summary: chunk.summary });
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
    groups.push({ scope: hit.scope, line: `- **${scope} · ${section}**：${text}` });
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

// ── 检索入口：读记忆 → 建索引 → 打分 → 预算内取 top-k ────────

interface ScopeView {
  file: string;
  md: string;
  index: MemoryIndex;
}

async function loadScopeView(cwd: string, scope: "global" | "project"): Promise<ScopeView | null> {
  const file = scope === "global" ? globalMemoryPath() : projectMemoryPath(cwd);
  const md = await readText(file);
  if (!md.trim()) return null;
  const index = buildIndex(scope, file, md, await loadIndex(file));
  return { file, md, index };
}

interface RetrievalResult {
  block: string;
  hits: RetrievedChunk[];
  pending: number;
  cold: boolean;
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

  const scored = scoreItems(
    available.flatMap((view) => view.index.chunks.map((chunk) => ({ scope: view.index.scope, chunk }))),
    query,
  );

  const strong = scored.filter((hit) => hit.score >= MIN_RELEVANCE);
  // 极短/泛提问（“继续”“ok”“下一步”）除了可能存在的命中，再补上每节最新条目，避免新会话看不见全局状态
  const compactQuery = query.trim().toLowerCase();
  const genericQuery =
    compactQuery.length === 0 ||
    /^(继续|接下来|下一步|接着|继续吧|go on|continue|next|proceed|ok|okay|好|可以)$/.test(compactQuery);
  const cold = strong.length === 0;
  const fallback = genericQuery ? available.flatMap((view) => coldStartChunks(view.index.scope, view.index.chunks)) : [];
  const pool = cold ? fallback : [...strong, ...fallback];

  const hits: RetrievedChunk[] = [];
  const seenText = new Set<string>();
  let used = 0;
  for (const hit of pool) {
    const key = normalizeBullet(hit.text);
    if (seenText.has(key)) continue;
    const cost = hit.text.length + 32;
    if (hits.length >= maxItems || used + cost > INJECT_CHAR_BUDGET) continue;
    seenText.add(key);
    hits.push(hit);
    used += cost;
  }

  const omitted = Math.max(0, pool.length - hits.length);
  return { block: renderRetrieved(query, hits, omitted, cold), hits, pending, cold };
}

// ── LLM 语义索引：给每条记忆生成关键词 + 一句话摘要（一次写入一次成本） ──

function parseEnrichment(raw: string): Map<string, { kw: string[]; summary: string }> {
  const out = new Map<string, { kw: string[]; summary: string }>();
  const start = raw.indexOf("[");
  const end = raw.lastIndexOf("]");
  if (start < 0 || end <= start) return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return out;
  }
  if (!Array.isArray(parsed)) return out;
  for (const item of parsed) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const id = typeof record.id === "string" ? record.id : "";
    if (!id) continue;
    const kwRaw = record.kw ?? record.keywords ?? "";
    const kw = Array.isArray(kwRaw)
      ? kwRaw.map((value) => String(value).trim()).filter(Boolean)
      : String(kwRaw)
          .split(/[,，;；|\/]/)
          .map((value) => value.trim())
          .filter(Boolean);
    const summary = typeof record.summary === "string" ? record.summary.trim() : typeof record.s === "string" ? record.s.trim() : "";
    out.set(id, { kw: kw.slice(0, 6), summary: summary.slice(0, 120) });
  }
  return out;
}

/**
 * 给索引里还没语义化的条目生成关键词 + 摘要。
 *
 * 用当前会话模型（ctx.modelRegistry.complete），一批最多 ENRICH_BATCH 条；失败只是降级为
 * 纯文本检索，不影响记忆写入。返回处理条数与错误信息。
 */
async function enrichPending(
  ctx: ExtensionContext,
  cwd: string,
  options: { scope?: "global" | "project"; maxBatches?: number; force?: boolean } = {},
): Promise<{ enriched: number; pending: number; error?: string }> {
  const model = ctx.model;
  if (!model) return { enriched: 0, pending: 0, error: "当前会话没有可用模型，跳过语义索引" };
  const scopes: Array<"global" | "project"> = options.scope ? [options.scope] : ["project", "global"];
  const maxBatches = options.maxBatches ?? 1;
  let enriched = 0;
  let pending = 0;

  for (const scope of scopes) {
    const view = await loadScopeView(cwd, scope);
    if (!view) continue;
    const attempted = new Set<string>();
    for (let batch = 0; batch < maxBatches; batch++) {
      const todo = view.index.chunks.filter((chunk) => !attempted.has(chunk.id) && (options.force || !chunk.enriched)).slice(
        0,
        ENRICH_BATCH,
      );
      if (todo.length === 0) break;
      for (const chunk of todo) attempted.add(chunk.id);

      const payload = todo
        .map((chunk) => `${chunk.id}\t${chunk.section}\t${chunk.text.slice(0, ENRICH_TEXT_LIMIT)}`)
        .join("\n");
      const prompt = [
        "你在为一个「编码助手的记忆库」建立语义检索索引。下面是若干条记忆条目，每行格式：id<TAB>章节<TAB>正文。",
        "请给每条生成：(1) 3-5 个检索关键词，中英文混合，包含同义词/缩写/相关技术名词；(2) 一句不超过 20 字的摘要。",
        '只输出 JSON 数组，形如 [{"id":"原样返回","kw":["词1","词2"],"summary":"摘要"}]，不要解释、不要代码块。',
        "",
        payload,
      ].join("\n");

      let text = "";
      try {
        const message = await ctx.modelRegistry.complete(
          model,
          { messages: [{ role: "user", content: prompt, timestamp: Date.now() }] },
          { signal: AbortSignal.timeout(ENRICH_TIMEOUT_MS) },
        );
        text = message.content
          .filter((part): part is { type: "text"; text: string } => part.type === "text")
          .map((part) => part.text)
          .join("\n");
      } catch (error) {
        return { enriched, pending, error: `语义索引请求失败：${error instanceof Error ? error.message : String(error)}` };
      }

      const updates = parseEnrichment(text);
      if (updates.size === 0) return { enriched, pending, error: "语义索引响应无法解析（已降级为纯文本检索）" };

      // 请求期间记忆可能被改：按最新内容重建，只把命中 id 的关键词/摘要并回去
      const freshMd = await readText(view.file);
      const fresh = buildIndex(scope, view.file, freshMd, view.index);
      for (const chunk of fresh.chunks) {
        if (!todo.some((item) => item.id === chunk.id)) continue;
        const update = updates.get(chunk.id);
        if (!update) continue;
        chunk.kw = update.kw;
        chunk.summary = update.summary;
        chunk.enriched = true;
        enriched += 1;
      }
      fresh.enrichedBy = `${model.provider}/${model.id}`;
      await saveIndex(view.file, fresh);
      view.index = fresh;
      if (todo.length < ENRICH_BATCH) break;
    }
    pending += view.index.chunks.filter((chunk) => !chunk.enriched).length;
  }

  return { enriched, pending };
}

// ── 云同步：GitHub 私有仓库记忆仓库 ────────────────────────

function cloudConfigPath(): string {
  return join(getAgentDir(), CLOUD_CONFIG_FILE);
}

function cloudRepoDir(): string {
  return join(getAgentDir(), CLOUD_DIR);
}

async function loadCloudConfig(): Promise<CloudConfig | null> {
  try {
    const raw = await readFile(cloudConfigPath(), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.repoUrl === "string" && parsed.repoUrl) {
      return { repoUrl: parsed.repoUrl, autoSync: !!parsed.autoSync };
    }
  } catch { /* ignore */ }
  return null;
}

async function saveCloudConfig(config: CloudConfig): Promise<void> {
  await writeText(cloudConfigPath(), JSON.stringify(config, null, 2));
}

/** 执行 git 命令，返回退出码与输出 */
async function git(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
      (err, stdout, stderr) => {
        const rawCode = (err as { code?: unknown } | null)?.code;
        resolve({ code: err ? (typeof rawCode === "number" ? rawCode : 1) : 0, stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

/** 项目标识：目录名（云端 projects/ 下的子目录名） */
function projectSlug(cwd: string): string {
  return basename(cwd) || "root";
}

/** 云端仓库 → 本地记忆的映射（push: 本地→云端；pull: 云端→本地） */
async function cloudEnsureRepo(config: CloudConfig): Promise<{ ok: boolean; message: string }> {
  const dir = cloudRepoDir();
  try {
    await readFile(join(dir, ".git", "HEAD"));
    // 已存在：尝试拉取最新（失败不阻塞，留待 push 前再试）
    const pull = await git(["pull", "--ff-only"], dir);
    if (pull.code !== 0 && !/Already up to date|up to date/i.test(pull.stdout + pull.stderr)) {
      return { ok: true, message: "仓库已存在（pull 未完全成功，push 时重试）" };
    }
    return { ok: true, message: "" };
  } catch {
    // 不存在：clone
    const parent = join(getAgentDir());
    const clone = await git(["clone", config.repoUrl, CLOUD_DIR], parent);
    if (clone.code !== 0) {
      return { ok: false, message: `clone 失败：${clone.stderr.trim() || clone.stdout.trim()}` };
    }
    return { ok: true, message: "" };
  }
}

/** push：本地记忆 → 云端仓库（本机为准，先 pull 基线再覆盖） */
async function cloudPush(cwd: string): Promise<{ ok: boolean; message: string }> {
  const config = await loadCloudConfig();
  if (!config) return { ok: false, message: "未配置云端仓库。先运行 /memory cloud set <仓库URL>" };

  const ensure = await cloudEnsureRepo(config);
  if (!ensure.ok) return ensure;
  const repo = cloudRepoDir();

  // 再次 pull 确保基线最新（容错）
  await git(["pull", "--ff-only"], repo);

  // 复制：全局记忆 + 当前项目记忆
  const pairs: Array<[string, string]> = [
    [globalMemoryPath(), join(repo, "global.md")],
    [projectMemoryPath(cwd), join(repo, "projects", projectSlug(cwd), "memory.md")],
  ];
  for (const [src, dst] of pairs) {
    const content = await readText(src);
    if (!content.trim()) continue; // 空记忆不上传
    await mkdir(join(dst, ".."), { recursive: true });
    await copyFile(src, dst);
  }

  const status = await git(["status", "--porcelain"], repo);
  if (status.code === 0 && !status.stdout.trim()) {
    return { ok: true, message: "云端已是最新，无需推送。" };
  }

  // commit 身份：优先 git 全局/仓库级，兜底默认
  const nameRes = await git(["config", "user.name"], repo);
  const emailRes = await git(["config", "user.email"], repo);
  const name = nameRes.stdout.trim() || "pi-memory-sync";
  const email = emailRes.stdout.trim() || "pi-memory-sync@local";

  const add = await git(["add", "-A"], repo);
  if (add.code !== 0) return { ok: false, message: `git add 失败：${add.stderr.trim()}` };
  const commit = await git(
    ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-m", `sync memory: ${projectSlug(cwd)}`],
    repo,
  );
  if (commit.code !== 0) return { ok: false, message: `git commit 失败：${commit.stderr.trim() || commit.stdout.trim()}` };
  const push = await git(["push"], repo);
  if (push.code !== 0) {
    return { ok: false, message: `git push 失败：${push.stderr.trim() || push.stdout.trim()}\n（检查网络/凭据/代理，或手动在 ${repo} 推送）` };
  }
  return { ok: true, message: `已推送记忆到云端（${projectSlug(cwd)}）` };
}

/** pull：云端 → 本地记忆（云端为准，覆盖本地） */
async function cloudPull(cwd: string): Promise<{ ok: boolean; message: string }> {
  const config = await loadCloudConfig();
  if (!config) return { ok: false, message: "未配置云端仓库。先运行 /memory cloud set <仓库URL>" };

  const ensure = await cloudEnsureRepo(config);
  if (!ensure.ok) return ensure;
  const repo = cloudRepoDir();

  const pull = await git(["pull", "--ff-only"], repo);
  if (pull.code !== 0 && !/Already up to date|up to date/i.test(pull.stdout + pull.stderr)) {
    return { ok: false, message: `git pull 失败：${pull.stderr.trim() || pull.stdout.trim()}` };
  }

  const pairs: Array<[string, string]> = [
    [join(repo, "global.md"), globalMemoryPath()],
    [join(repo, "projects", projectSlug(cwd), "memory.md"), projectMemoryPath(cwd)],
  ];
  let restored = 0;
  for (const [src, dst] of pairs) {
    const content = await readText(src);
    if (!content.trim()) continue;
    await mkdir(join(dst, ".."), { recursive: true });
    await copyFile(src, dst);
    restored++;
  }
  return { ok: true, message: restored > 0 ? `已从云端恢复记忆（全局 + ${projectSlug(cwd)}）` : "云端没有可恢复的记忆" };
}

async function cloudStatus(cwd: string): Promise<string> {
  const config = await loadCloudConfig();
  if (!config) return "未配置云端记忆仓库。运行 /memory cloud set <私有仓库URL> 开启。";
  const repo = cloudRepoDir();
  let local = "?", remote = "?";
  try {
    await readFile(join(repo, ".git", "HEAD"));
    const rev = await git(["rev-parse", "--short", "HEAD"], repo);
    local = rev.stdout.trim() || "?";
    const remoteRev = await git(["ls-remote", "origin", "HEAD"], repo);
    remote = remoteRev.stdout.split(/\s+/)[0]?.slice(0, 7) || "?";
  } catch { /* not cloned */ }
  return `云端仓库：${config.repoUrl}\n本地工作区：${repo}\n自动推送：${config.autoSync ? "开" : "关"}\n本地 HEAD：${local} / 远端 HEAD：${remote}`;
}

export default function (pi: ExtensionAPI) {
  // 防止预警/自动保存刷屏：只有进入更高档位才触发
  let warnBand = 0;
  // 自动推送节流时间戳
  let lastAutoSync = 0;
  // 本会话内跟踪的最近修改文件
  const sessionChanges = new Map<string, { tool: string; timestamp: number }>();
  // 本会话上一次注入的检索结果 hash（内容相同就不重复注入，避免刷 token）
  let lastInjectedHash = "";
  // 语义索引后台维护的互斥标记
  let enriching = false;

  /** 后台补语义索引：不阻塞主流程，失败静默降级 */
  const scheduleEnrich = (ctx: ExtensionContext) => {
    if (enriching) return;
    enriching = true;
    void enrichPending(ctx, ctx.cwd, { maxBatches: 1 })
      .catch(() => undefined)
      .finally(() => {
        enriching = false;
      });
  };

  pi.on("session_start", (_event, ctx) => {
    warnBand = 0;
    sessionChanges.clear();
    lastInjectedHash = "";
    scheduleEnrich(ctx);
  });

  // ── 按当前提问检索式注入（条目级 RAG；不动 system prompt 以保住 prompt 缓存） ──
  pi.on("before_agent_start", async (event, ctx) => {
    const query = event.messageType === "user" ? event.prompt : "";
    const retrieval = await retrieveMemories(ctx.cwd, query);

    const parts: string[] = [];
    if (retrieval.block) parts.push(retrieval.block);

    const changes = await readChanges(ctx.cwd);
    if (changes.length > 0) {
      const lines = changes
        .slice(0, 8)
        .map((c) => `- ${c.path}（${new Date(c.timestamp).toLocaleString().slice(5, 16)}，${c.tool}）`);
      parts.push(`## 最近修改的文件（自动跟踪）\n\n${lines.join("\n")}`);
    }

    if (parts.length === 0) {
      const hint =
        "（当前无记忆：可用 project_memory 保存项目状态与跨项目经验，写入后后续提问会按相关性自动检索注入。）";
      if (lastInjectedHash === hint) return;
      lastInjectedHash = hint;
      return { message: { customType: "project-memory", content: hint, display: false } };
    }

    const footer =
      "\n\n（以上为按当前提问从记忆库检索出的条目；需要其它部分用 project_memory operation=search query=… 或 operation=read section=<章节>。）";
    const content = parts.join("\n\n") + footer;
    const hash = hashText(content);
    if (hash === lastInjectedHash) return;
    lastInjectedHash = hash;

    return { message: { customType: "project-memory", content, display: false } };
  });

  // ── LLM 工具：project_memory（支持 global / project 两级） ──
  pi.registerTool({
    name: "project_memory",
    label: "Memory",
    description:
      "读取/检索/追加/重写或清空记忆。记忆分两级：scope=global 为跨项目全局记忆（长期偏好、经验、习惯，存 ~/.pi/agent/memory.md）；scope=project 为当前项目记忆（目标/进度/决策/待办/关键文件，存 .pi/memory.md，同项目多会话共享）。" +
      "每次提问已按相关性自动检索注入部分条目；search 用关键词主动找更多，read 取单个章节全文，index 重建语义索引（关键词 + 摘要）。" +
      "章节：goal(目标) progress(当前任务) completed(已完成) decisions(决策) todos(待办) files(关键文件) notes(备注)。" +
      "append 会自动跳过与已有条目完全重复的内容。",
    promptSnippet: "跨会话检索/保存记忆（按相关性检索；全局偏好 + 项目目标/进度/决策/待办）",
    promptGuidelines: [
      "Injected memory is retrieval-based: only the entries relevant to the current question are shown. When you need different memory, call operation=search with concrete keywords (not a full sentence) or operation=read with a section name; never assume the injected subset is the whole memory.",
      "Use project_memory to save important project state (goals, progress, decisions, todos, key files) when completing a milestone, when the context is nearly full, or when the user asks to remember or save progress. Use scope=project for project state; use scope=global for cross-project preferences, reusable techniques, and coding habits.",
      "Use operation=append to add a few bullets to an existing section (identical bullets are skipped automatically); use operation=rewrite to replace the whole memory with a fresh snapshot (structure: 目标/当前任务/已完成/决策/待办/关键文件/备注). Keep rewrites compact: progress 3-5 open items, completed milestones only, whole file under ~3500 characters.",
    ],
    parameters: Type.Object({
      operation: StringEnum(["read", "search", "index", "append", "rewrite", "clear"] as const, {
        description:
          "read=读取记忆（带 section 取单节，不带则返回概览）；search=按 query 检索条目；index=重建/补齐语义索引；append=向某 section 追加要点；rewrite=整体重写记忆；clear=清空记忆",
      }),
      scope: Type.Optional(
        StringEnum(["global", "project", "all"] as const, {
          description: "global=跨项目全局记忆；project=当前项目记忆（默认）；all=两级都算（search/index 可用）",
        }),
      ),
      section: Type.Optional(
        StringEnum([...SECTIONS], {
          description: "章节：goal/progress/completed/decisions/todos/files/notes。append 时必填，read 时可选（只返回该章节）",
        }),
      ),
      query: Type.Optional(
        Type.String({ description: "search 的检索词（关键词优于长句，可中英混排）" }),
      ),
      content: Type.Optional(
        Type.String({ description: "要写入的内容：append 时为纯文本要点（每行一条）；rewrite 时为完整 Markdown 记忆" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const isGlobal = params.scope === "global";
      const isAll = params.scope === "all";
      const file = isGlobal ? globalMemoryPath() : projectMemoryPath(ctx.cwd);

      if (params.operation === "search") {
        const query = params.query?.trim() ?? "";
        if (!query) {
          return { content: [{ type: "text", text: "search 需要提供 query（关键词，如 “BM25 索引” 或 “memory index”）。" }], details: {} };
        }
        const scoped: Array<"global" | "project"> = isAll || !params.scope ? ["project", "global"] : [isGlobal ? "global" : "project"];
        const views = (await Promise.all(scoped.map((scope) => loadScopeView(ctx.cwd, scope)))).filter(
          (view): view is ScopeView => view !== null,
        );
        const hits = views
          .flatMap((view) => scoreChunks(view.index.scope, query, view.index.chunks))
          .sort((left, right) => right.score - left.score)
          .slice(0, 12);
        if (hits.length === 0) {
          return {
            content: [{ type: "text", text: `没有命中 “${query}” 的条目。（换个关键词，或 operation=read 看章节概览）` }],
            details: { query, hits: 0 },
          };
        }
        const lines = hits.map((hit, index) => {
          const scope = hit.scope === "global" ? "全局" : "项目";
          const section = SECTION_TITLES[hit.section] ?? hit.section;
          return `${index + 1}. [${scope}/${section}] ${hit.text}`;
        });
        return {
          content: [{ type: "text", text: `检索 “${query}”（${hits.length} 条）：\n\n${lines.join("\n")}` }],
          details: { query, hits: hits.length },
        };
      }

      if (params.operation === "index") {
        const scopes: Array<"global" | "project"> = isAll || !params.scope ? ["project", "global"] : [isGlobal ? "global" : "project"];
        const results: string[] = [];
        for (const scope of scopes) {
          const result = await enrichPending(ctx, ctx.cwd, { scope, maxBatches: 3 });
          results.push(
            `${scope === "global" ? "全局" : "项目"}：本次语义化 ${result.enriched} 条，仍待处理 ${result.pending} 条` +
              (result.error ? `（${result.error}）` : ""),
          );
        }
        return { content: [{ type: "text", text: results.join("\n") }], details: { scopes } };
      }

      return withFileMutationQueue(file, async () => {
        const current = await readText(file);

        switch (params.operation) {
          case "read": {
            const section = params.section as (typeof SECTIONS)[number] | undefined;
            if (section && current.trim()) {
              return {
                content: [{ type: "text", text: readSection(current, section) }],
                details: { scope: isGlobal ? "global" : "project", section },
              };
            }
            if (!current.trim()) {
              return {
                content: [
                  {
                    type: "text",
                    text: `（${isGlobal ? "全局" : "项目"}记忆为空）\n\n可用 operation=append/rewrite 保存，例如：\n` + MEMORY_TEMPLATE,
                  },
                ],
                details: { scope: isGlobal ? "global" : "project", length: 0 },
              };
            }
            // 概览：不再把整份 20KB 文件塞回上下文
            const index = buildIndex(isGlobal ? "global" : "project", file, current, await loadIndex(file));
            const { sections } = parseMemory(current);
            const enriched = index.chunks.filter((chunk) => chunk.enriched).length;
            const lines = [
              `${isGlobal ? "全局" : "项目"}记忆 ${formatSize(current.length)}：共 ${index.chunks.length} 条，已语义化 ${enriched} 条`,
              ...sections.map((section) => {
                const count = sectionLines(section.body).filter((line) => line.trim().startsWith("-")).length;
                return `· ${SECTION_TITLES[section.key] ?? section.title}（${section.key}）：${formatSize(section.body.length)}，${count} 条`;
              }),
              "",
              "取单节全文：operation=read section=<章节>；按相关性找条目：operation=search query=<关键词>",
            ];
            return {
              content: [{ type: "text", text: lines.join("\n") }],
              details: { scope: isGlobal ? "global" : "project", length: current.length, chunks: index.chunks.length, enriched },
            };
          }
          case "append": {
            const section = (params.section ?? "notes") as (typeof SECTIONS)[number];
            const content = params.content?.trim() ?? "";
            if (!content) {
              return { content: [{ type: "text", text: "append 需要提供 content（要追加的要点）。" }], details: {} };
            }
            const { text: next, added, skipped } = appendToSection(current, section, content);
            if (added === 0) {
              return {
                content: [
                  {
                    type: "text",
                    text: `${SECTION_TITLES[section] ?? section} 章节里已经有这 ${skipped} 条完全相同的内容，跳过未写入。`,
                  },
                ],
                details: { scope: isGlobal ? "global" : "project", section, added: 0, skipped },
              };
            }
            await writeText(file, next);
            scheduleEnrich(ctx);
            return {
              content: [
                {
                  type: "text",
                  text:
                    `已追加到${isGlobal ? "全局" : "项目"}记忆的 "${SECTION_TITLES[section] ?? section}" 章节（${added} 条` +
                    `${skipped > 0 ? `，${skipped} 条重复已跳过` : ""}；该节现共 ${formatSize(next.length)}）。`,
                },
              ],
              details: { scope: isGlobal ? "global" : "project", section, added, skipped, length: next.length },
            };
          }
          case "rewrite": {
            const content = params.content?.trim() ?? "";
            if (!content) {
              return { content: [{ type: "text", text: "rewrite 需要提供 content（完整的新记忆内容）。" }], details: {} };
            }
            await writeText(file, content);
            scheduleEnrich(ctx);
            return {
              content: [{ type: "text", text: `${isGlobal ? "全局" : "项目"}记忆已整体更新（${content.length} 字符）。` }],
              details: { scope: isGlobal ? "global" : "project", length: content.length },
            };
          }
          case "clear": {
            await writeText(file, "");
            lastInjectedHash = "";
            return { content: [{ type: "text", text: `${isGlobal ? "全局" : "项目"}记忆已清空。` }], details: {} };
          }
          default:
            return { content: [{ type: "text", text: `未知操作: ${params.operation}` }], details: {} };
        }
      });
    },
  });

  // ── 自动维护 1：跟踪 edit/write 修改的文件 ──────────────────
  pi.on("tool_result", (event, ctx) => {
    if (event.isError) return;
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const raw = event.input?.path;
    if (typeof raw !== "string" || !raw) return;
    try {
      const abs = resolve(ctx.cwd, raw);
      const rel = relative(ctx.cwd, abs).split(sep).join("/");
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) ||
          rel === CONFIG_DIR_NAME || rel.startsWith(`${CONFIG_DIR_NAME}/`)) return; // 忽略项目外及记忆/配置自身的写入
      sessionChanges.set(rel, { tool: event.toolName, timestamp: Date.now() });
    } catch { /* ignore */ }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (sessionChanges.size > 0) {
      const existing = await readChanges(ctx.cwd);
      const byPath = new Map(existing.map((c) => [c.path, c]));
      for (const [path, info] of sessionChanges) {
        byPath.set(path, { path, tool: info.tool, timestamp: info.timestamp });
      }
      const merged = Array.from(byPath.values()).sort((a, b) => b.timestamp - a.timestamp);
      await writeChanges(ctx.cwd, merged);
      sessionChanges.clear();
    }

    // 空闲时补语义索引（新增条目还只有纯文本，先能检索，再补关键词/摘要）
    scheduleEnrich(ctx);

    // ── 自动推送（autoSync 开启时，记忆变化后节流同步） ────
    try {
      const config = await loadCloudConfig();
      if (config?.autoSync) {
        const now = Date.now();
        if (now - lastAutoSync > AUTO_SYNC_THROTTLE_MS) {
          lastAutoSync = now;
          const pushResult = await cloudPush(ctx.cwd);
          if (!pushResult.ok) {
            ctx.ui.notify(`云同步失败：${pushResult.message}`, "warning");
          }
        }
      }
    } catch { /* ignore */ }
  });

  // ── 自动维护 2：上下文接近上限时自动触发记忆保存 ────────────
  pi.on("turn_end", (_event, ctx) => {
    const percent = ctx.getContextUsage()?.percent;
    if (percent == null) return;

    const band = percent >= CRITICAL_THRESHOLD ? 3 : percent >= AUTO_SAVE_THRESHOLD ? 2 : 1;
    if (band > warnBand) {
      warnBand = band;
      if (band >= 2) {
        pi.sendUserMessage(
          "上下文使用率即将达到上限。请立即用 project_memory 工具（scope=project, operation=rewrite）把项目状态写成**紧凑**快照：" +
            "goal ≤ 3 条；progress 只留当前未完成的 3–5 条；completed 只留里程碑（≤ 8 条，一行一条）；" +
            "decisions ≤ 6 条（附原因）；todos ≤ 6 条；files ≤ 8 条；notes ≤ 8 条。" +
            "整个文件控制在 3500 字符内——不要逐条搬运旧内容，旧条目该合就合、该删就删。" +
            "完成后简要告知用户可安全新开会话继续。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify(
          `上下文已用 ${percent.toFixed(0)}%，已自动触发记忆保存（agent 结束后执行）。新开会话后记忆会自动注入。`,
          "warning",
        );
      }
      if (band === 3) {
        ctx.ui.notify(
          `⚠️ 上下文 ${percent.toFixed(0)}%（临界）！保存完成后建议立即 /new 新开会话。`,
          "error",
        );
      }
    }
  });

  // ── /memory 命令 ──────────────────────────────────────────
  pi.registerCommand("memory", {
    description: "记忆：/memory 概览 · search 检索 · index 重建语义索引 · global 全局 · save 保存 · compact 压缩 · clear 清空 · cloud 云同步",
    getArgumentCompletions: (prefix) => {
      const words = ["global", "search", "index", "save", "compact", "clear", "clear-global", "cloud", "cloud set", "cloud push", "cloud pull", "cloud status", "cloud on", "cloud off"];
      return words.filter((w) => w.startsWith(prefix)).map((w) => ({ value: w, label: w }));
    },
    handler: async (args, ctx) => {
      const arg = args.trim();

      // ── 检索：手动用关键词找条目（自动注入只给最相关的几条） ──
      if (arg === "search" || arg.startsWith("search ")) {
        const query = arg.slice("search".length).trim();
        if (!query) {
          ctx.ui.notify("用法：/memory search <关键词>，例如 /memory search BM25 索引", "info");
          return;
        }
        const retrieval = await retrieveMemories(ctx.cwd, query, 10);
        if (retrieval.hits.length === 0) {
          ctx.ui.notify(`没有命中 “${query}” 的条目。`, "info");
          return;
        }
        const lines = retrieval.hits.map((hit) => {
          const scope = hit.scope === "global" ? "全局" : "项目";
          const section = SECTION_TITLES[hit.section] ?? hit.section;
          return `· [${scope}/${section}] ${hit.text}`;
        });
        ctx.ui.notify([`检索 “${query}”（${lines.length} 条）：`, ...lines].join("\n").slice(0, 3000), "info");
        return;
      }

      // ── 语义索引：给尚未语义化的条目补关键词 + 摘要 ──
      if (arg === "index" || arg === "index force") {
        const force = arg === "index force";
        ctx.ui.notify(force ? "正在重建全部条目的语义索引…" : "正在补未语义化的记忆条目…", "info");
        const results: string[] = [];
        for (const scope of ["project", "global"] as const) {
          const result = await enrichPending(ctx, ctx.cwd, { scope, maxBatches: force ? 8 : 3, force });
          results.push(
            `${scope === "global" ? "全局" : "项目"}：本次语义化 ${result.enriched} 条，待处理 ${result.pending} 条` +
              (result.error ? `（${result.error}）` : ""),
          );
        }
        ctx.ui.notify(`语义索引已更新\n${results.join("\n")}\n（索引缓存：.pi/memory.index.json / ~/.pi/agent/memory.index.json）`, "info");
        return;
      }

      // ── 云同步子命令 ──────────────────────────────────────
      if (arg.startsWith("cloud")) {
        const sub = arg.slice("cloud".length).trim();
        if (sub === "set") {
          ctx.ui.notify("用法：/memory cloud set <私有仓库URL>，例如 /memory cloud set https://github.com/你/记忆仓库.git", "info");
          return;
        }
        if (sub.startsWith("set ")) {
          const repoUrl = sub.slice(4).trim();
          const validUrl = /^(https?:|git@|file:)/.test(repoUrl) || /^[a-zA-Z]:[\\/]/.test(repoUrl);
          if (!validUrl) {
            ctx.ui.notify(`仓库地址无效：${repoUrl}（需 http(s):// 或 git@ 或本地路径）`, "error");
            return;
          }
          const prev = await loadCloudConfig();
          await saveCloudConfig({ repoUrl, autoSync: prev?.autoSync ?? false });
          ctx.ui.notify(`已配置云端记忆仓库：${repoUrl}\n首次推送请运行 /memory cloud push（私有仓库需已配置 git 凭据/代理）`, "info");
          return;
        }
        if (sub === "push" || sub === "sync") {
          ctx.ui.notify("正在推送记忆到云端…", "info");
          const result = await cloudPush(ctx.cwd);
          ctx.ui.notify(result.message, result.ok ? "info" : "error");
          return;
        }
        if (sub === "pull") {
          ctx.ui.notify("正在从云端拉取记忆…", "info");
          const result = await cloudPull(ctx.cwd);
          ctx.ui.notify(result.message, result.ok ? "info" : "error");
          return;
        }
        if (sub === "status") {
          ctx.ui.notify(await cloudStatus(ctx.cwd), "info");
          return;
        }
        if (sub === "on") {
          const config = await loadCloudConfig();
          if (!config) { ctx.ui.notify("未配置云端仓库。先运行 /memory cloud set <URL>", "error"); return; }
          await saveCloudConfig({ ...config, autoSync: true });
          ctx.ui.notify("自动推送已开启：记忆变化后自动同步到云端。", "info");
          return;
        }
        if (sub === "off") {
          const config = await loadCloudConfig();
          if (config) await saveCloudConfig({ ...config, autoSync: false });
          ctx.ui.notify("自动推送已关闭。", "info");
          return;
        }
        ctx.ui.notify("用法：/memory cloud set <URL> · push · pull · status · on · off", "info");
        return;
      }

      if (arg === "save") {
        pi.sendUserMessage(
          "请使用 project_memory 工具（scope=project, operation=rewrite）把当前项目的状态保存为结构化项目记忆：" +
            "包括目标、当前任务与进度、已完成事项、重要决策、待办、关键文件。" +
            "progress 只写当前未完成的 3–5 条，completed 只写里程碑（≤ 8 条），总长度控制在 3500 字符内。" +
            "如有跨项目偏好的经验也可用 scope=global 追加。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify("已触发记忆保存（AI 正在生成记忆快照）…", "info");
        return;
      }

      if (arg === "compact") {
        pi.sendUserMessage(
          "请把项目记忆（.pi/memory.md）压缩成紧凑快照，用 project_memory 工具 operation=rewrite 整体写回：" +
            "合并重复条目；progress 只留当前未完成的 3–5 条（已完成的移到 completed 或删掉）；" +
            "completed 合成里程碑行（≤ 8 条）；decisions/files/notes 去重并保留仍有效的；todos 只留未完成的。" +
            "整个文件控制在 3500 字符内，不要丢仍是事实的信息。如全局记忆也有冗余，用 scope=global 一并压缩。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify("已触发记忆压缩（AI 会重写为紧凑快照）…", "info");
        return;
      }

      if (arg === "clear") {
        const ok = await ctx.ui.confirm("清空项目记忆", `确定要清空 ${projectMemoryPath(ctx.cwd)} 吗？此操作不可撤销。`);
        if (!ok) return;
        await writeText(projectMemoryPath(ctx.cwd), "");
        ctx.ui.notify("项目记忆已清空。", "info");
        return;
      }

      if (arg === "clear-global") {
        const ok = await ctx.ui.confirm("清空全局记忆", `确定要清空 ${globalMemoryPath()} 吗？此操作不可撤销。`);
        if (!ok) return;
        await writeText(globalMemoryPath(), "");
        ctx.ui.notify("全局记忆已清空。", "info");
        return;
      }

      const isGlobal = arg === "global";
      const file = isGlobal ? globalMemoryPath() : projectMemoryPath(ctx.cwd);
      const memory = await readText(file);
      if (!memory.trim()) {
        ctx.ui.notify(
          isGlobal ? "全局记忆为空。可运行 /memory save 让 AI 生成项目记忆；跨项目经验可在对话中要求保存到全局。" : "项目记忆为空。运行 /memory save 让 AI 生成项目记忆快照。",
          "info",
        );
        return;
      }

      // 默认只给概览（全部 20KB 塞进 notify 既看不清也刷屏），要看具体内容用 /memory <section>
      const { sections } = parseMemory(memory);
      const wanted = SECTIONS.includes(arg as (typeof SECTIONS)[number]) ? arg : undefined;
      if (wanted) {
        ctx.ui.notify(readSection(memory, wanted).slice(0, 2500), "info");
        return;
      }

      const index = buildIndex(isGlobal ? "global" : "project", file, memory, await loadIndex(file));
      const enriched = index.chunks.filter((chunk) => chunk.enriched).length;
      const lines = [
        `${isGlobal ? "全局" : "项目"}记忆：${file}`,
        `总大小 ${formatSize(memory.length)}${memory.length > MEMORY_SIZE_WARN ? "  ⚠ 偏大，建议 /memory compact" : ""}`,
        `检索索引：${index.chunks.length} 条条目，已语义化 ${enriched} 条（未语义化的先靠纯文本检索）`,
        "",
        ...sections.map((section) => {
          const count = sectionLines(section.body).filter((line) => line.trim().startsWith("-")).length;
          return `· ${SECTION_TITLES[section.key] ?? section.title}（${section.key}）：${formatSize(section.body.length)}，${count} 条`;
        }),
        "",
        "按关键词检索：/memory search <关键词>",
        "补齐语义索引：/memory index（force 全量重建）",
        "展开单节：/memory goal|progress|completed|decisions|todos|files|notes",
        "压缩：/memory compact（AI 重写为紧凑快照）",
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
