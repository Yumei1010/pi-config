import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { retrieveMemories } from "./retrieval.ts";

const rate = (n: number, total: number) => `${n}/${total}${total ? "（" + Math.round(n * 100 / total) + "%）" : ""}`;

/** Session totals only. Never keep query text or retrieved memory as telemetry. */
export class SessionStats {
  private auto = 0;
  private matched = 0;
  private manual = 0;
  private found = 0;
  private injected = 0;
  private duplicates = 0;
  private tokens = 0;
  private chars = 0;
  private calls = 0;
  private used = 0;
  private cost = 0;
  private overviews = 0;
  private semantic = { used: 0, pending: 0, failed: 0 };

  record(result: Awaited<ReturnType<typeof retrieveMemories>>) {
    this.auto++;
    if (result.semantic) this.semantic[result.semantic.state]++;
    if (result.matched) this.matched++;
    if (result.cold && result.hits.length) this.overviews++;
    this.injected += result.hits.length;
    this.duplicates += result.decisions.filter((d) => d.reason === "已注入").length;
    this.tokens += result.tokens;
    this.chars += result.block.length;
  }

  search(total: number) {
    this.manual++;
    if (total) this.found++;
  }

  usage(record: Parameters<ExtensionAPI["appendUsage"]>[0]) {
    this.calls++;
    this.used += record.usage.totalTokens ?? 0;
    this.cost += record.usage.cost?.total ?? 0;
  }

  report() {
    return ["本次会话的记忆统计",
      `自动命中 ${rate(this.matched, this.auto)} · 另有概览 ${this.overviews} 次 · 手动命中 ${rate(this.found, this.manual)}`,
      `注入 ${this.injected} 条 · 重复跳过 ${this.duplicates} 条 · ${this.chars} 字符 · 估算 ${this.tokens} tokens`,
      `自动向量检索 ${this.semantic.used} 次 · 尚无向量 ${this.semantic.pending} 次 · 故障回退 ${this.semantic.failed} 次`,
      `索引整理子任务（已报告用量）${this.calls} 次 · ${this.used} tokens · Pi 费用合计 $${this.cost.toFixed(6)}`,
      "自动命中统计有效候选，包含已注入而跳过的条目。用量不含外部向量服务。"].join("\n");
  }
}
