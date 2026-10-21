/**
 * 极简状态栏 - 多彩版
 *
 * 数据口径与内置 footer 完全一致（对齐 dist/modes/interactive/components/footer.js）：
 * - 统计范围：getEntries() 中所有 assistant 消息、带 usage 的 toolResult 消息、branch_summary/compaction 条目
 * - 费用：使用 provider 返回的真实 usage.cost.total（美元），不再硬编码模型价格
 * - 缓存命中率：最新一条 assistant 消息的 cacheRead/(input+cacheRead+cacheWrite)
 * - 数字格式化：复用内置 formatTokens 逻辑（>=10k 取整，<10k 保留一位小数）
 */

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";

/** 订阅配额缓存（避免每次渲染都请求） */
interface PlanQuota {
  /** 5小时窗口百分比（0-100） */
  fiveHour: number | undefined;
  /** 每周窗口百分比 */
  weekly: number | undefined;
  /** 每月百分比 */
  monthly: number | undefined;
  /** 拉取失败原因（用于状态栏提示；成功时不设） */
  error?: "no-credential" | "fetch-failed";
}

const EMPTY_QUOTA: PlanQuota = { fiveHour: undefined, weekly: undefined, monthly: undefined };

/** 各 provider 独立的订阅配额缓存（含各自的拉取时间） */
let goQuota: PlanQuota = EMPTY_QUOTA;
let ccQuota: PlanQuota = EMPTY_QUOTA;
let goFetchedAt = 0;
let ccFetchedAt = 0;
const QUOTA_TTL_MS = 30_000; // 30s 内不重复请求（配额更新更及时）

/** 从 auth.json 读取 provider 的 API key 或 cookie（目前仅 OpenCode Go 使用） */
async function getAuthEntry(provider: string): Promise<{ key?: string; cookie?: string } | undefined> {
  try {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { homedir } = await import("node:os");
    const raw = await readFile(join(homedir(), ".pi", "agent", "auth.json"), "utf-8");
    const d = JSON.parse(raw);
    const e = d?.[provider];
    if (!e) return undefined;
    return { key: e.key, cookie: e.value ?? e.cookie };
  } catch {
    return undefined;
  }
}

/** 拉取 OpenCode Go 订阅配额（rolling/weekly/monthly，官方 /v1/usage） */
async function fetchOpenCodeGoQuota(): Promise<PlanQuota> {
  const auth = await getAuthEntry("opencode-go");
  if (!auth?.key) return { fiveHour: undefined, weekly: undefined, monthly: undefined };
  try {
    const res = await fetch("https://opencode.ai/zen/go/v1/usage", {
      headers: { Authorization: `Bearer ${auth.key}` },
    });
    if (!res.ok) return { fiveHour: undefined, weekly: undefined, monthly: undefined };
    const d = await res.json() as {
      usage?: {
        rolling?: { percent?: number };
        weekly?: { percent?: number };
        monthly?: { percent?: number };
      };
    };
    return {
      fiveHour: d.usage?.rolling?.percent,
      weekly: d.usage?.weekly?.percent,
      monthly: d.usage?.monthly?.percent,
    };
  } catch {
    return { fiveHour: undefined, weekly: undefined, monthly: undefined };
  }
}

/**
 * Command Code 配额数据源（与 pi-commandcode-provider 的 /commandcode-quota 同一套 alpha 端点）。
 *
 * 旧实现走 `https://api.commandcode.ai/internal/billing/{credits,subscriptions}` + 浏览器 Cookie，
 * 2026-10 起该端点已不再接受 Cookie（一律 401 `UNAUTHORIZED`），状态栏因此永远显示「配额 --」。
 * 现在改用 Provider API：`Authorization: Bearer <API key>`。
 */
const CC_API_BASE = "https://api.commandcode.ai";
const CC_QUOTA_TIMEOUT_MS = 15_000;

/** Command Code 的 provider id（pi-commandcode-provider 注册为 "commandcode"；兼容官方 CLI 的 "command-code"） */
const CC_PROVIDERS = new Set(["commandcode", "command-code"]);

/** 凭据文件查找顺序，与 pi-commandcode-provider 的 src/api-key.ts 一致 */
const CC_AUTH_PATHS: readonly (readonly string[])[] = [
  [".commandcode", "auth.json"],
  [".pi", "agent", "auth.json"],
  [".omp", "agent", "auth.json"],
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 非负有限数字才认；NaN / 负数 / 非数字一律视为缺失 */
function numOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** 取第一个对象型候选（兼容 camelCase / snake_case 与嵌套位置的差异） */
function firstRecord(...values: unknown[]): Record<string, unknown> | undefined {
  return values.find(isRecord) as Record<string, unknown> | undefined;
}

/** used / cap → 百分比（cap 缺失或为 0 时返回 undefined） */
function percentOf(used: number | undefined, cap: number | undefined): number | undefined {
  if (used === undefined || cap === undefined || cap <= 0) return undefined;
  return Math.min(100, (used / cap) * 100);
}

/** 从 auth.json 的凭据条目里取 key（pi 的 api 型 / oauth 型 / 官方 CLI 的裸 key 三种 shape） */
function apiKeyFromCredential(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const type = value.type;
  if (type === "oauth") return typeof value.access === "string" ? value.access : undefined;
  if (type === "api") return typeof value.key === "string" ? value.key : undefined;
  if (typeof value.access === "string") return value.access;
  if (typeof value.key === "string") return value.key;
  return undefined;
}

/**
 * 解析 Command Code API key。
 *
 * 顺序与 pi-commandcode-provider 一致：环境变量 → ~/.commandcode/auth.json →
 * ~/.pi/agent/auth.json → ~/.omp/agent/auth.json。auth.json 里的条目名可能是官方 CLI 写的
 * "command-code"，也可能是 pi provider id "commandcode"，两者都认。
 *
 * 注意：不要再依赖 ~/.pi/agent/command-code-cookie.txt —— 那是旧 Cookie 方案的遗留文件，
 * 过期后表现为「配额永远不显示」，且无法区分「过期」与「没有配额」。
 */
async function getCommandCodeApiKey(): Promise<string | undefined> {
  const env = process.env.COMMAND_CODE_API_KEY || process.env.COMMANDCODE_API_KEY;
  if (env) return env;

  try {
    const { readFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const { homedir } = await import("node:os");
    const home = homedir();
    for (const parts of CC_AUTH_PATHS) {
      try {
        const parsed: unknown = JSON.parse(await readFile(join(home, ...parts), "utf-8"));
        if (!isRecord(parsed)) continue;
        if (typeof parsed.apiKey === "string" && parsed.apiKey) return parsed.apiKey;
        for (const name of ["commandcode", "command-code"]) {
          const entry = parsed[name];
          if (typeof entry === "string" && entry) return entry;
          const key = apiKeyFromCredential(entry);
          if (key) return key;
        }
      } catch {
        // 文件不存在或格式错误：继续看下一个来源
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** 带超时信号的 Command Code alpha 端点 GET；非 2xx 抛带 status 的错误 */
async function ccGet(path: string, key: string, signal: AbortSignal): Promise<unknown> {
  const res = await fetch(`${CC_API_BASE}${path}`, {
    headers: { accept: "application/json", Authorization: `Bearer ${key}` },
    signal,
  });
  if (!res.ok) {
    const error = new Error(`Command Code ${path} failed with ${res.status}`) as Error & { status?: number };
    error.status = res.status;
    throw error;
  }
  return res.json();
}

/**
 * 拉取 Command Code 订阅配额。
 *
 * - 5h / 周：`/alpha/billing/credits` 的 `windowLimits.{fiveHour,weekly}`，used / cap
 * - 月：`/alpha/usage/summary` 的本计费周期 totalCost（已用）与 `credits.monthlyCredits`（剩余），
 *   总量取两者之和 —— 这样 GOAT 以外的套餐、加减额度、购买额外 credits 都不会算错，
 *   也不需要维护写死的套餐价目表（旧实现的 CC_PLANS 一旦 planId 对不上就整行消失）
 * - 组织账号需要 `orgId`，从 `/alpha/whoami` 取；个人账号为 null，直接省略该参数
 */
async function fetchCommandCodeQuota(): Promise<PlanQuota> {
  const key = await getCommandCodeApiKey();
  if (!key) return { ...EMPTY_QUOTA, error: "no-credential" };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CC_QUOTA_TIMEOUT_MS);
  try {
    let orgId: string | undefined;
    try {
      const who = await ccGet("/alpha/whoami", key, controller.signal);
      const org = isRecord(who) ? firstRecord(who.org) : undefined;
      if (org && typeof org.id === "string") orgId = org.id;
    } catch (error) {
      // key 无效时不必继续请求另外两个端点（它们只会同样 401）
      const status = (error as { status?: number }).status;
      if (status === 401 || status === 403) return { ...EMPTY_QUOTA, error: "fetch-failed" };
    }

    const query = orgId ? `?orgId=${encodeURIComponent(orgId)}` : "";
    const [creditsRaw, summaryRaw] = await Promise.all([
      ccGet(`/alpha/billing/credits${query}`, key, controller.signal).catch(() => undefined),
      ccGet(`/alpha/usage/summary${query}`, key, controller.signal).catch(() => undefined),
    ]);

    const creditsRoot = isRecord(creditsRaw) ? creditsRaw : undefined;
    const credits = isRecord(creditsRoot?.credits) ? creditsRoot.credits : undefined;
    // 线上响应里 windowLimits 在顶层；同时兼容嵌在 credits 内与 snake_case 的历史形状
    const windowLimits = firstRecord(
      creditsRoot?.windowLimits,
      creditsRoot?.window_limits,
      credits?.windowLimits,
      credits?.window_limits,
    );
    const fiveHour = firstRecord(windowLimits?.fiveHour, windowLimits?.five_hour);
    const weekly = firstRecord(windowLimits?.weekly);

    const monthlyRemaining = numOrUndefined(credits?.monthlyCredits) ?? numOrUndefined(credits?.monthly_credits);
    const monthlyUsed = numOrUndefined(isRecord(summaryRaw) ? summaryRaw.totalCost : undefined);
    // 只有“已用”和“剩余”都拿到才能算月百分比；只拿到一个时宁可留空，
    // 否则会把“剩余未知”当成 0 而显示 100%
    const monthlyTotal =
      monthlyUsed !== undefined && monthlyRemaining !== undefined ? monthlyUsed + monthlyRemaining : 0;

    const quota: PlanQuota = {
      fiveHour: percentOf(numOrUndefined(fiveHour?.used), numOrUndefined(fiveHour?.cap)),
      weekly: percentOf(numOrUndefined(weekly?.used), numOrUndefined(weekly?.cap)),
      monthly: monthlyTotal > 0 ? Math.min(100, ((monthlyUsed ?? 0) / monthlyTotal) * 100) : undefined,
    };
    if (quota.fiveHour === undefined && quota.weekly === undefined && quota.monthly === undefined) {
      // 端点通了但结构不认识（上游改版）——标成失败，比显示「配额 --」更容易发现
      return { ...EMPTY_QUOTA, error: "fetch-failed" };
    }
    return quota;
  } catch {
    return { ...EMPTY_QUOTA, error: "fetch-failed" };
  } finally {
    clearTimeout(timer);
  }
}

/** 按 provider 拉取对应订阅配额（带缓存；force 时强制刷新） */
async function fetchPlanQuota(provider: string, force = false): Promise<PlanQuota> {
  const isGo = provider === "opencode-go";
  const isCc = CC_PROVIDERS.has(provider);
  if (!isGo && !isCc) return EMPTY_QUOTA;

  // 每个 provider 独立 TTL：切换 provider 时不会读到另一家的缓存
  const fetchedAt = isGo ? goFetchedAt : ccFetchedAt;
  const cached = isGo ? goQuota : ccQuota;
  if (!force && Date.now() - fetchedAt < QUOTA_TTL_MS) return cached;

  const quota = isGo ? await fetchOpenCodeGoQuota() : await fetchCommandCodeQuota();
  if (isGo) {
    goQuota = quota;
    goFetchedAt = Date.now();
  } else {
    ccQuota = quota;
    ccFetchedAt = Date.now();
  }
  return quota;
}



/** 根据百分比选色（状态栏色阶） */
function pctColor(pct: number): any {
  return pct > 90 ? "error" : pct > 75 ? "warning" : pct > 50 ? "muted" : pct > 20 ? "success" : "dim";
}

/**
 * 配额百分比格式化为短字符串。
 *
 * Command Code 的百分比由 used/cap 相除得出（如 3/7 → 42.85714285714286），
 * 直接插值会撑爆状态栏，因此整数不留小数、小数保留一位。
 */
function formatPercent(pct: number): string {
  const rounded = Math.round(pct * 10) / 10;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

/** 与内置 footer 相同的数字格式化（10k 以下保留一位小数，以上取整） */
function formatTokens(count: number): string {
  if (count < 1000) return count.toString();
  if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
  if (count < 1000000) return `${Math.round(count / 1000)}k`;
  if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
  return `${Math.round(count / 1000000)}M`;
}

interface Stats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  /** 最新一条 assistant 消息的缓存命中率（百分比），无则 undefined */
  cacheHitRate: number | undefined;
}

export default function (pi: ExtensionAPI) {
  let stats: Stats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, cacheHitRate: undefined };

  /** 全量重扫会话，口径与内置 footer 完全一致 */
  function scanHistory(ctx: ExtensionContext) {
    const next: Stats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, cacheHitRate: undefined };
    try {
      for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type === "message" && entry.message.role === "assistant") {
          const u = entry.message.usage;
          if (!u) continue;
          next.input += u.input;
          next.output += u.output;
          next.cacheRead += u.cacheRead;
          next.cacheWrite += u.cacheWrite;
          next.cost += u.cost?.total ?? 0;

          // 与内置 footer 相同：只用最新一条 assistant 消息算命中率
          const promptTokens = u.input + u.cacheRead + u.cacheWrite;
          if (promptTokens > 0) {
            next.cacheHitRate = (u.cacheRead / promptTokens) * 100;
          }
        } else if (entry.type === "message" && entry.message.role === "toolResult" && entry.message.usage) {
          const u = entry.message.usage;
          next.input += u.input;
          next.output += u.output;
          next.cacheRead += u.cacheRead;
          next.cacheWrite += u.cacheWrite;
          next.cost += u.cost?.total ?? 0;
        } else if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
          const u = entry.usage;
          next.input += u.input;
          next.output += u.output;
          next.cacheRead += u.cacheRead;
          next.cacheWrite += u.cacheWrite;
          next.cost += u.cost?.total ?? 0;
        }
      }
    } catch { /* ignore */ }
    stats = next;
  }

  function render(ctx: ExtensionContext) {
    const t = ctx.ui.theme;
    // 显示美化模型名（CC · DeepSeek V4 Flash），而非带厂商前缀的原始 id
    const modelName = ctx.model?.name || ctx.model?.id || "?";
    const usage = ctx.getContextUsage();
    const maxCtx = ctx.model?.contextWindow ?? 0;
    const ctxPct = usage?.percent != null ? `${usage.percent.toFixed(1)}%/${formatTokens(maxCtx)}` : "?/?";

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

    // 费用 — 与内置 footer 同口径（provider 真实费用，美元；0 时不显示）
    if (stats.cost > 0) {
      ctx.ui.setStatus("s6", t.fg("warning", `$${stats.cost.toFixed(3)}`));
    } else {
      ctx.ui.setStatus("s6", undefined as any);
    }

    // 订阅配额 — 仅当当前 provider 是订阅制（OpenCode Go / Command Code）时显示。
    // Command Code 的 provider id 是 "commandcode"（pi-commandcode-provider），额外兼容官方 CLI 的 "command-code"。
    // 配额取 Provider API（Bearer key），与浏览器 Cookie 无关。
    const prov = ctx.model?.provider ?? "";
    const isGo = prov === "opencode-go";
    if (!isGo && !CC_PROVIDERS.has(prov)) {
      ctx.ui.setStatus("s7", undefined as any);
      return;
    }

    // 按当前 provider 取对应配额（go 显示 opencode，cc 显示 command code）
    const q = isGo ? goQuota : ccQuota;
    const parts: string[] = [];
    if (q.fiveHour !== undefined) {
      parts.push(t.fg(pctColor(q.fiveHour), `5h ${formatPercent(q.fiveHour)}`));
    }
    if (q.weekly !== undefined) {
      parts.push(t.fg(pctColor(q.weekly), `周 ${formatPercent(q.weekly)}`));
    }
    if (q.monthly !== undefined) {
      parts.push(t.fg(pctColor(q.monthly), `月 ${formatPercent(q.monthly)}`));
    }
    if (parts.length > 0) {
      ctx.ui.setStatus("s7", parts.join(" "));
    } else if (q.error === "no-credential") {
      // 没登录/没配 key：直接说清楚，别让人以为是“没配额”
      ctx.ui.setStatus("s7", t.fg("dim", "配额 未登录"));
    } else if (q.error === "fetch-failed") {
      // 有 key 但请求/解析失败（上游改版、网络、key 失效）
      ctx.ui.setStatus("s7", t.fg("warning", "配额 拉取失败"));
    } else {
      ctx.ui.setStatus("s7", t.fg("dim", "配额 --"));
    }
  }

  function clear(ctx: ExtensionContext) {
    for (const k of ["s1", "s2", "s3", "s4", "s5", "s6", "s7"] as const) {
      ctx.ui.setStatus(k, undefined as any);
    }
  }

  /**
   * 判断 ctx 是否仍有效。
   *
   * ctx 的属性 getter 每次都会执行 runner 的 assertActive()；一旦发生 /reload、新会话、
   * fork 或切换会话，旧 ctx 的任意属性访问都会抛 stale 错误。因此 async await 之后
   * 必须先做这道检查，否则后续 render() 抛出的异常会变成未处理的 Promise 拒绝，
   * 直接导致 pi 进程退出（uncaughtException）。
   */
  function isCtxActive(ctx: ExtensionContext): boolean {
    try {
      void ctx.mode; // 只读探测：命中任意 getter 即触发 assertActive()
      return true;
    } catch {
      return false;
    }
  }

  pi.on("session_start", async (_event, ctx) => {
    scanHistory(ctx);
    render(ctx);
    // 启动即异步拉取订阅配额（避免新会话显示旧值/空值）
    const provider = ctx.model?.provider ?? "";
    try {
      await fetchPlanQuota(provider);
    } catch {
      // fetchPlanQuota 内部已兜底，此处仅防止意外异常外泄
    }
    // await 期间可能发生 reload / 新会话 / 切换会话；旧 ctx 已失效时跳过重渲染
    if (isCtxActive(ctx)) render(ctx);
  });

  // agent_end 时所有消息已持久化到 sessionManager（message_end 时 appendMessage），
  // 全量重扫与内置 footer 的渲染结果保持一致。
  pi.on("agent_end", async (_event, ctx) => {
    scanHistory(ctx);
    render(ctx);
    // 每轮对话结束强制刷新订阅配额（绕过缓存），再重渲染
    const provider = ctx.model?.provider ?? "";
    try {
      await fetchPlanQuota(provider, true);
    } catch {
      // fetchPlanQuota 内部已兜底，此处仅防止意外异常外泄
    }
    // await 期间可能发生 reload / 新会话 / 切换会话；旧 ctx 已失效时跳过重渲染
    if (isCtxActive(ctx)) render(ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => clear(ctx));
}
