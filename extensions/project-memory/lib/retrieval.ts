import { isAbsolute } from "node:path";
import { SECTION_TITLES, hashText, normalizeBullet, parseMemory, formatSize, sectionKeyOf } from "./document.ts";
import { readChanges } from "./files.ts";
import { stateName } from "./entries.ts";
import { identifierQuery, tokenize, type RetrievedChunk } from "./lexical.ts";
import { rank, hitKey, isGenericQuery, type ScopeFilter } from "./ranking.ts";
import { citation, evidence, excerpt, label, scopeName } from "./presentation.ts";
import type { MemoryScope } from "./indexing.ts";
export { fuseRanks, isGenericQuery } from "./ranking.ts";

const INJECT_CHAR_BUDGET = 2200;
const INJECT_TOKEN_BUDGET = 1100;
const INJECT_MAX_ITEMS = 14;
const SEARCH_PAGE_SIZE = 5;
const RECENT_DAYS = 7;
// A provider-independent estimate, counted over everything we actually pass to Pi.
export const estimatedTokens = (s: string) => Math.ceil(Buffer.byteLength(s, "utf8") / 3);
const fits = (s: string) => s.length <= INJECT_CHAR_BUDGET && estimatedTokens(s) <= INJECT_TOKEN_BUDGET;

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

export async function searchMemories(cwd: string, query: string, scopes?: ScopeFilter) {
  return (await rank(cwd, query, scopes)).ranked;
}

const skippedWarning = (scopes: MemoryScope[]) => scopes.length
  ? `已跳过不可用的来源（${scopes.map(scopeName).join("、")}），请运行 /memory doctor。` : "";

export async function searchPage(cwd: string, query: string, page = 1, scopes?: ScopeFilter) {
  const { ranked: hits, skipped } = await rank(cwd, query, scopes);
  const total = hits.length;
  const pages = Math.max(1, Math.ceil(total / SEARCH_PAGE_SIZE));
  if (!Number.isInteger(page) || page < 1 || page > pages) throw new Error(`页码范围 1–${pages}`);
  const start = (page - 1) * SEARCH_PAGE_SIZE;
  const current = hits.slice(start, start + SEARCH_PAGE_SIZE);
  const lines = current.map((hit, i) =>
    `${start + i + 1}. [${label(hit)}] ${excerpt(hit, query, 330)}\n${citation(hit)}`);
  const title = total ? `检索 “${query.slice(0, 100)}”（共 ${total} 条，第 ${page}/${pages} 页）` :
    `没有命中 “${query.slice(0, 100)}” 的条目。`;
  if (page < pages) lines.push(`下一页使用 search --page ${page + 1} <关键词> 或工具参数 page=${page + 1}`);
  if (skipped.length) lines.push(skippedWarning(skipped));
  return { text: [title, ...lines].join("\n"), details: { query, hits: current.length, page, pages, total } };
}

interface Decision { hit: RetrievedChunk; reason: string; }
interface RetrievalOptions { seen?: ReadonlySet<string>; includeChanges?: boolean; }
const injectionKey = (hit: RetrievedChunk, shown: string) => hashText(hitKey(hit) + ":" + hit.parentId + ":" + shown);

async function recentFiles(cwd: string, query: string, generic: boolean, seen: ReadonlySet<string>) {
  const tokens = new Set(tokenize(query));
  const now = Date.now();
  const items = [];
  for (const { path, timestamp, tool } of await readChanges(cwd)) {
    if (timestamp < now - RECENT_DAYS * 86400000 || timestamp > now + 60000 || !path || isAbsolute(path)
      || path.length > 190 || /[\\:\x00-\x1f]/.test(path) || /(^|\/)(\.pi|\.git|\.{1,2})(\/|$)/i.test(path)) continue;
    const key = hashText(JSON.stringify([cwd, path, timestamp]));
    if (seen.has(key) || (!generic && !tokenize(path).some((t) => tokens.has(t)))) continue;
    items.push({ key, line: `- ${path}（${new Date(timestamp).toISOString().slice(0, 10)} · ${tool}）` });
    if (items.length === 3) break;
  }
  return items;
}

export async function retrieveMemories(cwd: string, query: string, maxItems = INJECT_MAX_ITEMS, options: RetrievalOptions = {}) {
  const { ranked, weak, overview, pending, skipped } = await rank(cwd, query, undefined, true);
  const cold = !ranked.length;
  const seen = options.seen ?? new Set<string>();
  const decisions: Decision[] = [];
  const hits: RetrievedChunk[] = [];
  const keys: string[] = [];
  const sections = new Map<string, number>();
  const seenText = new Set<string>();
  const byParent = new Map<string, number>();
  const lines: string[] = [];
  const changes = options.includeChanges ? await recentFiles(cwd, query, isGenericQuery(query), seen) : [];
  const files = changes.length ? ["## 近期相关文件", ...changes.map((c) => c.line)] : [];
  const title = cold ? "## 记忆概览" : "## 相关记忆";
  const footer = "（记忆仅作参考。可用 project_memory search 检索更多条目，read 读取章节。）";
  const render = (rows: string[]) => rows.length || files.length
    ? [...(rows.length ? [title, ...rows] : []), ...files, footer].join("\n") : "";
  const rankedKeys = new Set(ranked.map(hitKey));
  const question = new Set(tokenize(query, false)).size >= 3;
  const identifiers = [...query.matchAll(/[a-z0-9_.#+/@-]{2,}/gi)].map(([word]) => word.replace(/\.$/, ""))
    .filter(identifierQuery).map((word) => word.toLowerCase());
  let matched = false;
  const pool = [...ranked, ...overview.filter((item) => !rankedKeys.has(hitKey(item)))]
    .sort((a, b) => Number(!!b.meta?.pinned) - Number(!!a.meta?.pinned));
  for (const hit of pool) {
    const section = `${hit.scope}:${hit.section}`;
    const parent = `${hit.sourcePath}:${hit.parentId}`;
    const shown = excerpt(hit, query, 560);
    const key = injectionKey(hit, shown);
    const normalized = normalizeBullet(hit.text);
    const fallback = !hit.score;
    let reason = "";
    const evidence = hit.evidence;
    if (hit.meta && hit.meta.state !== "active") reason = stateName[hit.meta.state];
    else if (question && evidence?.expanded && !evidence.exact && evidence.similarity === undefined &&
        evidence.tokens.length < 2 && !identifiers.some((word) => hit.text.toLowerCase().includes(word))) {
      reason = "仅命中一个标识符拆词";
    }
    if (reason) {
      decisions.push({ hit, reason });
      continue;
    }
    if (!fallback) matched = true;
    if (seen.has(key)) reason = "已注入";
    else if (seenText.has(normalized)) reason = "重复内容";
    else if (hits.length >= maxItems) reason = "数量上限";
    else if ((byParent.get(parent) ?? 0) >= 2) reason = "同条目切片上限";
    else if (fallback && ((sections.get(section) ?? 0) >= 2 || hits.length >= 10)) reason = "概览数量上限";
    if (!reason) {
      const line = `- **${label(hit)}** ${shown}\n  ${citation(hit)}`;
      if (!fits(render([...lines, line]))) reason = "超出字符或 token 预算";
      else {
        lines.push(line);
        hits.push(hit);
        keys.push(key);
        seenText.add(normalized);
        byParent.set(parent, (byParent.get(parent) ?? 0) + 1);
        sections.set(section, (sections.get(section) ?? 0) + 1);
      }
    }
    decisions.push({ hit, reason: reason || "入选" });
  }
  for (const hit of weak) if (!overview.length) decisions.push({ hit, reason: "低于自动检索阈值" });
  keys.push(...changes.map((c) => c.key));
  const block = render(lines);
  return { block, hits, pending, cold, matched, decisions, keys, warning: skippedWarning(skipped), tokens: estimatedTokens(block) };
}

export async function explain(cwd: string, query: string, seen: ReadonlySet<string>) {
  const result = await retrieveMemories(cwd, query, INJECT_MAX_ITEMS, { seen, includeChanges: true });
  const lines = result.decisions.slice(0, 8).map(({ hit, reason }) =>
    `[${reason}] ${label(hit)} · ${excerpt(hit, query, 80)}\n${evidence(hit)}\n${citation(hit)}`);
  const omitted = result.decisions.length - lines.length;
  if (omitted) {
    const reasons = [...new Set(result.decisions.slice(8).map((d) => d.reason))];
    lines.push(`其余 ${omitted} 条（${reasons.join("、")}）`);
  }
  if (!lines.length) lines.push("没有匹配的记忆。");
  if (result.warning) lines.push(result.warning);
  return [`自动注入预览 · ${result.hits.length} 条 · ${result.block.length}/${INJECT_CHAR_BUDGET} 字符 · 估算 ${result.tokens}/${INJECT_TOKEN_BUDGET} tokens`, ...lines].join("\n");
}
