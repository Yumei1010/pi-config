import { stateName } from "./entries.ts";
import { identifierQuery, tokenize, type RetrievedChunk } from "./lexical.ts";

// These cutoffs are specific to the pinned local encoder. Hosted models have other score scales.
const MIN_LOCAL_LEAD = 0.40;
const LOCAL_NEIGHBOUR_GAP = 0.05;
const MIN_BIGRAM_SUPPORT = 0.30;

/** Compile query-level evidence once. Search remains inclusive, while both explain and
 * automatic delivery apply this same filter before deduplication and budget accounting. */
export function injectionFilter(query: string, ranked: readonly RetrievedChunk[], local: boolean) {
  const question = new Set(tokenize(query, false)).size >= 3;
  const identifiers = [...query.matchAll(/[a-z0-9_.#+/@-]{2,}/gi)].map(([word]) => word.replace(/\.$/, ""))
    .filter(identifierQuery).map((word) => word.toLowerCase());
  const lead = local ? ranked.reduce((best, hit) =>
    hit.meta && hit.meta.state !== "active" ? best : Math.max(best, hit.evidence?.similarity ?? 0), 0) : 0;

  return (hit: RetrievedChunk): string => {
    if (hit.meta && hit.meta.state !== "active") return stateName[hit.meta.state];
    const proof = hit.evidence;
    if (!proof || proof.exact) return "";
    if (proof.similarity !== undefined) {
      if (local && proof.bm25 === undefined &&
          (lead < MIN_LOCAL_LEAD || proof.similarity < lead - LOCAL_NEIGHBOUR_GAP)) {
        return "仅有较弱的向量证据，保留给手动搜索";
      }
      return "";
    }
    if (!question || proof.tokens.length !== 1) return "";
    if (proof.expanded && !identifiers.some((word) => hit.text.toLowerCase().includes(word))) {
      return "仅命中一个标识符拆词";
    }
    if (/^[\u4e00-\u9fff]{2}$/.test(proof.tokens[0])) {
      const keywordOnly = proof.fields.length === 1 && proof.fields[0] === "关键词";
      const unsupported = local && proof.belowThreshold !== undefined && proof.belowThreshold < MIN_BIGRAM_SUPPORT;
      if (keywordOnly || unsupported) return "仅命中一个中文双字词，缺少其他证据";
    }
    return "";
  };
}
