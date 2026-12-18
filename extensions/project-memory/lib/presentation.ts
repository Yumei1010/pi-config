import { SECTION_TITLES } from "./document.ts";
import { stateName } from "./entries.ts";
import type { RetrievedChunk } from "./lexical.ts";
import type { MemoryScope } from "./indexing.ts";

export const scopeName = (scope: MemoryScope) => scope === "global" ? "全局" : scope === "project" ? "项目" : "共享库 " + scope.slice(8);
export const citation = (hit: RetrievedChunk) =>
  `来源：${hit.sourcePath}:${hit.lineStart}-${hit.lineEnd} [${(hit.meta?.id ?? hit.parentId).slice(0, 12)}]`;

export function label(hit: RetrievedChunk) {
  const state = hit.meta?.state ?? "active";
  return [scopeName(hit.scope), SECTION_TITLES[hit.section] ?? hit.section,
    ...(state === "active" ? [] : [stateName[state]]), ...(hit.meta?.pinned ? ["固定"] : [])].join(" · ");
}

/** Clip the display only. Prefer an exact phrase, then the longest matched token. */
export function excerpt(hit: RetrievedChunk, query: string, limit: number) {
  const text = hit.text.replace(/\s+/g, " ").trim();
  if (text.length <= limit) return text;
  const normalized = text.toLowerCase();
  const terms = [query.trim().toLowerCase(), ...(hit.evidence?.tokens ?? []).slice().sort((a, b) => b.length - a.length)];
  const at = terms.map((s) => normalized.indexOf(s)).find((i) => i >= 0) ?? 0;
  let start = Math.min(text.length - limit, Math.max(0, at - Math.floor(limit / 3)));
  let end = Math.min(text.length, start + limit);
  if (start && /[\uDC00-\uDFFF]/.test(text[start])) start--;
  if (end < text.length && /[\uDC00-\uDFFF]/.test(text[end])) end++;
  return (start ? "…" : "") + text.slice(start, end) + (end === text.length ? "" : "…");
}

export function evidence(hit: RetrievedChunk) {
  const data = hit.evidence;
  if (!data) return "概览";
  const fields = [...data.fields];
  if (data.exact) fields.push("精确短语");
  if (data.preferred) fields.push("文本命中优先");
  if (data.expanded) fields.push("标识符拆词");
  if (data.bm25 != null) fields.push("BM25 加权 " + data.bm25.toFixed(3));
  if (data.similarity != null) fields.push("余弦 " + data.similarity.toFixed(3));
  if (data.belowThreshold != null) fields.push("余弦 " + data.belowThreshold.toFixed(3) + "（未参与融合）");
  if (data.tokens.length) fields.push("匹配 " + data.tokens.slice(0, 5).map((s) => s.slice(0, 28)).join(" / "));
  return fields.join(" · ");
}
