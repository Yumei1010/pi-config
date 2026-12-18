/**
 * 极简状态栏 - 多彩版
 *
 * 对齐内置 footer 的会话用量统计（dist/modes/interactive/components/footer.js）：
 * - 统计范围：assistant、toolResult、branch_summary、compaction 和独立 usage 条目
 * - 费用：使用 Pi 的 usage.cost.total（美元），不硬编码模型价格
 * - 缓存命中率：最新一条 assistant 消息的 cacheRead/(input+cacheRead+cacheWrite)
 * - 数字格式化：复用内置 formatTokens 逻辑（>=10k 取整，<10k 保留一位小数）
 *
 * 不显示订阅配额：Command Code / OpenCode Go 的配额端点结构反复变动，维护成本高于收益，
 * 需要看配额时用 `/commandcode-quota`（Command Code 官方 provider 扩展自带）。
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

/** 与内置 footer 相同的数字格式化（10k 以下保留一位小数，以上取整） */
function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

function entryUsage(entry: SessionEntry) {
  switch (entry.type) {
    case "message":
      if (entry.message.role === "assistant" || entry.message.role === "toolResult") return entry.message.usage;
      return undefined;
    case "usage":
    case "branch_summary":
    case "compaction":
      return entry.usage;
  }
}

/** 会话累计值跨分支和压缩，缓存命中率只看最近一次主对话回复。 */
function summarize(entries: readonly SessionEntry[]) {
  let input = 0, output = 0, cost = 0;
  let cacheHitRate: number | undefined;
  for (const entry of entries) {
    const usage = entryUsage(entry);
    if (!usage) continue;
    input += usage.input;
    output += usage.output;
    cost += usage.cost?.total ?? 0;
    if (entry.type === "message" && entry.message.role === "assistant") {
      const promptTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      cacheHitRate = promptTokens > 0 ? (usage.cacheRead / promptTokens) * 100 : undefined;
    }
  }
  return { input, output, cost, cacheHitRate };
}

export default function (pi: ExtensionAPI) {
  function refresh(_event: unknown, ctx: ExtensionContext) {
    const stats = summarize(ctx.sessionManager.getEntries());
    const t = ctx.ui.theme;
    // 显示美化模型名（CC · DeepSeek V4 Flash），而非带厂商前缀的原始 id
    const modelName = ctx.model?.name || ctx.model?.id || "?";
    const usage = ctx.getContextUsage();
    const maxCtx = usage?.contextWindow ?? ctx.model?.contextWindow;
    const percent = usage?.percent != null ? `${usage.percent.toFixed(1)}%` : "?";
    const ctxPct = `${percent}/${maxCtx ? formatTokens(maxCtx) : "?"}`;

    // 模型名 — 亮色
    ctx.ui.setStatus("s1", t.fg("accent", modelName));

    // 上下文 — 按使用率阶梯着色
    const pct = usage?.percent ?? 0;
    const ctxColor = pct > 80 ? "error" : pct > 60 ? "warning" : pct > 40 ? "muted" : pct > 20 ? "success" : "dim";
    ctx.ui.setStatus("s2", t.fg(ctxColor, `上下文 ${ctxPct}`));

    // 输入 — 蓝色
    ctx.ui.setStatus("s3", t.fg("muted", `输入 ${formatTokens(stats.input)}`));

    // 输出 — 青色
    ctx.ui.setStatus("s4", t.fg("muted", `输出 ${formatTokens(stats.output)}`));

    // 缓存命中率 — 与内置 footer 同口径（最新消息瞬时值）
    const hitStr = stats.cacheHitRate !== undefined ? stats.cacheHitRate.toFixed(1) + "%" : "--";
    const hitColor =
      stats.cacheHitRate === undefined
        ? "dim"
        : stats.cacheHitRate > 90
          ? "success"
          : stats.cacheHitRate > 70
            ? "warning"
            : "error";
    ctx.ui.setStatus("s5", t.fg(hitColor, `缓存命中 ${hitStr}`));

    // 费用 — 与内置 footer 同口径（美元；0 时不显示）
    if (stats.cost > 0) {
      ctx.ui.setStatus("s6", t.fg("warning", `$${stats.cost.toFixed(3)}`));
    } else {
      ctx.ui.setStatus("s6", undefined);
    }
  }

  function clear(ctx: ExtensionContext) {
    for (const k of ["s1", "s2", "s3", "s4", "s5", "s6"] as const) {
      ctx.ui.setStatus(k, undefined);
    }
  }

  pi.on("session_start", refresh);
  pi.on("agent_end", refresh);
  pi.on("model_select", refresh);
  pi.on("session_compact", refresh);
  pi.on("session_tree", refresh);
  // 异步标题可能晚于 agent_end，此时命名用量也已写入会话。
  pi.on("session_info_changed", refresh);
  pi.on("session_shutdown", (_event, ctx) => clear(ctx));
}
