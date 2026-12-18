/**
 * Provider Switch 插件
 *
 * 在 DeepSeek 直连 / OpenCode Go 订阅 / Command Code 之间切换模型。
 *
 * 用法：
 *   /switch           打开交互选择器
 *   /switch ds        切到 DeepSeek 直连（动态取可用模型，优先 deepseek-flash）
 *   /switch go        切到 OpenCode Go (opencode-go/deepseek-v4-flash)
 *   /switch cc        切到 Command Code（provider id 为 commandcode，由捆绑的
 *                     pi-commandcode-provider 提供，需先 /login）
 *   /switch deepseek/deepseek-v4-pro   直接切到指定 provider/model
 *
 * 说明：
 *   - OpenCode Go 是 OpenAI/Anthropic 兼容 API，基础地址 https://opencode.ai/zen/go/v1
 *   - 大部分模型走 /chat/completions，Qwen/MiniMax 走 /messages，GPT-5.6-Luna 走 /responses
 *   - API Key 存于 auth.json 的 "opencode-go" 条目
 *   - Command Code 不再在本插件里注册 provider：早期手写的 "command-code" provider 与
 *     pi-commandcode-provider 的 "commandcode" 指向同一个上游（api.commandcode.ai/provider/v1）
 *     却各自维护模型清单，容易混淆且连接不稳，现已统一用上游维护的 commandcode。
 *     （auth.json 里的 command-code 条目仍被 pi-commandcode-provider 当作凭据回退源读取。）
 *   - TokenRhythm（基元律动）provider 与 /sync-models 命令已于 2026-09-16 移除
 *     （免费额度用尽，不再使用）；如需恢复请查 git 历史。
 *   - 历史遗留：pi 0.86 的 transcript 规范化曾让 pi-commandcode-provider 0.7.0 丢掉系统提示词
 *     与工具声明，当时在本插件里加过一个「附加式垫片」；上游 0.7.3 已自带同一适配
 *     （src/transcript.ts），2026-09-30 用 -ne -e 只加载 provider 的暗号实验验证后垫片已移除。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

// 只维护快捷键策略。菜单、快捷键和健康检查都以 Pi 运行时的目录和认证为准。
const PROVIDERS = [
  {
    id: "deepseek", aliases: ["ds", "deepseek"], env: "DEEPSEEK_API_KEY",
    modelsUrl: "https://api.deepseek.com/v1/models",
    preferred: ["deepseek-flash", "deepseek-v4-flash", "deepseek-v4-pro"],
  },
  {
    id: "opencode-go", aliases: ["go", "opencode-go", "opencode"], env: "OPENCODE_API_KEY",
    modelsUrl: "https://opencode.ai/zen/go/v1/models",
    preferred: ["deepseek-v4-flash"],
  },
  {
    id: "commandcode", aliases: ["cc", "cco", "cc-oauth", "commandcode"], env: "COMMAND_CODE_API_KEY",
    modelsUrl: "https://api.commandcode.ai/provider/v1/models",
    preferred: [],
  },
];

const AUTH_SOURCES = {
  stored: "auth.json / 登录", runtime: "运行时", environment: "环境变量",
  fallback: "provider 回退凭据", models_json_key: "models.json", models_json_command: "凭据命令",
};

async function checkProvider(ctx: ExtensionContext, { id, env, modelsUrl }: typeof PROVIDERS[number]) {
  const registry = ctx.modelRegistry;
  const status = registry.getProviderAuthStatus(id);
  const name = id.padEnd(13);
  // 交给 Pi 解析 OAuth、环境变量和 !command。原始 auth.json 中的表达式不能用作 Bearer。
  const key = status.configured ? (await registry.getApiKeyForProvider(id))?.trim() : undefined;
  const usable = key && !key.startsWith("$") && !key.startsWith("!") && !/^COMMAND_?CODE_API_KEY$/.test(key);
  const source = status.source ? AUTH_SOURCES[status.source] : "Pi";
  const credential = usable
    ? `  ✅ ${name} 已配置（${source}）`
    : `  ❌ ${name} 凭据不可用（检查 auth.json / ${env} / /login）`;

  // 自定义 baseUrl 可能使用代理专属凭据，不能拿它请求另一个站点的官方目录。
  const models = registry.getAll().filter((model) => model.provider === id);
  const origin = new URL(modelsUrl).origin;
  if (models.some((model) => !model.baseUrl?.startsWith(origin + "/") && model.baseUrl !== origin)) {
    return { credential, connectivity: `  —  ${name} 使用自定义端点，已跳过官方目录检查` };
  }
  const start = Date.now();
  let connectivity: string;
  try {
    const response = await fetch(modelsUrl, {
      headers: usable && models.length && id !== "commandcode" ? { Authorization: `Bearer ${key}` } : {},
      signal: AbortSignal.timeout(10_000),
      redirect: "error",
    });
    await response.body?.cancel();
    connectivity = `  ${response.ok ? "✅" : "❌"} ${name} HTTP ${response.status} (${Date.now() - start}ms)`;
  } catch {
    connectivity = `  ❌ ${name} 连接失败 (${Date.now() - start}ms)`;
  }
  return { credential, connectivity };
}

// DeepSeek 官方兼容参数（与 pi 内置 deepseek 一致）
const DEEPSEEK_COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  maxTokensField: "max_tokens" as const,
  requiresReasoningContentOnAssistantMessages: true,
  thinkingFormat: "deepseek" as const,
};

// 普通 OpenAI 兼容模型的安全参数（关闭不支持的 reasoning_effort / developer role）
const OPENAI_COMPAT_SAFE = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
};

async function chooseModel(arg: string, ctx: ExtensionContext) {
  const slash = arg.indexOf("/");
  if (slash > 0 && slash < arg.length - 1) {
    // 只拆首个斜杠。显式输入允许访问任意 provider，以及自身含斜杠的模型 ID。
    const model = ctx.modelRegistry.find(arg.slice(0, slash), arg.slice(slash + 1));
    if (!model) ctx.ui.notify(`模型不存在：${arg}`, "error");
    return model;
  }

  const available = ctx.modelRegistry.getAvailable();
  if (!arg) {
    const items = new Map<string, typeof available[number]>(PROVIDERS.flatMap(({ id }) => available
      .filter((model) => model.provider === id)
      .map((model) => [`${id}/${model.id}  —  ${model.name}`, model] as const)));
    if (items.size === 0) {
      ctx.ui.notify("没有可用的模型，请先 /login 或运行 /health。", "error");
      return;
    }
    const picked = await ctx.ui.select("切换模型（DeepSeek / Go / Command Code）", [...items.keys()]);
    if (!picked) return;
    const model = items.get(picked);
    // 选择框打开期间 provider 后台可能已刷新目录。
    if (!model) return;
    const current = ctx.modelRegistry.find(model.provider, model.id);
    if (!current) ctx.ui.notify("模型目录已更新，所选模型已下架。请重新运行 /switch。", "warning");
    return current;
  }

  const target = PROVIDERS.find(({ aliases }) => aliases.includes(arg));
  if (!target) {
    ctx.ui.notify(`未知参数 "${arg}"。用法 /switch [ds|go|cc|provider/model]`, "error");
    return;
  }
  const candidates = available.filter((m) => m.provider === target.id);
  if (!candidates.length) {
    ctx.ui.notify(`没有可用的 ${target.id} 模型，请检查 ${target.env} 或 /login。可运行 /health 检查凭据。`, "error");
    return;
  }
  if (target.id === "commandcode") return candidates.find((m) => m.id.includes("sonnet")) ?? candidates[0];
  for (const id of target.preferred) {
    const match = candidates.find((m) => m.id === id);
    if (match) return match;
  }
  return candidates[0];
}

export default function (pi: ExtensionAPI) {
  // ── 注册 OpenCode Go provider ──────────────────────────────
  pi.registerProvider("opencode-go", {
    name: "OpenCode Go",
    baseUrl: "https://opencode.ai/zen/go/v1",
    api: "openai-completions",
    // Key 走 auth.json 的 "opencode-go" 条目（不设 apiKey 避免 env 依赖）
    models: [
      // ── DeepSeek 系列（完整 reasoning + deepseek thinking 格式）──
      {
        id: "deepseek-v4-flash",
        name: "Go · DeepSeek V4 Flash",
        reasoning: true,
        input: ["text"],
        cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
        contextWindow: 1000000,
        maxTokens: 384000,
        compat: DEEPSEEK_COMPAT,
        thinkingLevelMap: { minimal: null, low: "low", medium: null, high: "high", max: "max" },
      },
      {
        id: "deepseek-v4-pro",
        name: "Go · DeepSeek V4 Pro",
        reasoning: true,
        input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
        contextWindow: 1000000,
        maxTokens: 384000,
        compat: DEEPSEEK_COMPAT,
        thinkingLevelMap: { minimal: null, low: null, medium: null, high: "high", max: "max" },
      },

      // ── Kimi 系列 ──
      { id: "kimi-k2.7-code", name: "Go · Kimi K2.7 Code", reasoning: false, input: ["text"],
        cost: { input: 0.95, output: 4.0, cacheRead: 0.19, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },
      { id: "kimi-k2.6", name: "Go · Kimi K2.6", reasoning: false, input: ["text"],
        cost: { input: 0.95, output: 4.0, cacheRead: 0.16, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },
      { id: "kimi-k3", name: "Go · Kimi K3", reasoning: false, input: ["text"],
        cost: { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },

      // ── GLM 系列 ──
      { id: "glm-5.2", name: "Go · GLM 5.2", reasoning: false, input: ["text"],
        cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },
      { id: "glm-5.1", name: "Go · GLM 5.1", reasoning: false, input: ["text"],
        cost: { input: 1.4, output: 4.4, cacheRead: 0.26, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },

      // ── Grok ──
      { id: "grok-4.5", name: "Go · Grok 4.5", reasoning: false, input: ["text"],
        cost: { input: 2.0, output: 6.0, cacheRead: 0.3, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },

      // ── Hy3 / MiMo ──
      { id: "hy3", name: "Go · Hy3", reasoning: false, input: ["text"],
        cost: { input: 0.14, output: 0.58, cacheRead: 0.035, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },
      { id: "mimo-v2.5", name: "Go · MiMo V2.5", reasoning: false, input: ["text"],
        cost: { input: 0.14, output: 0.28, cacheRead: 0.0028, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },
      { id: "mimo-v2.5-pro", name: "Go · MiMo V2.5 Pro", reasoning: false, input: ["text"],
        cost: { input: 0.435, output: 0.87, cacheRead: 0.003625, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768, compat: OPENAI_COMPAT_SAFE },

      // ── Qwen 系列（Anthropic /messages 格式）──
      { id: "qwen3.7-max", name: "Go · Qwen 3.7 Max", api: "anthropic-messages", reasoning: false, input: ["text"],
        cost: { input: 2.5, output: 7.5, cacheRead: 0.5, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768 },
      { id: "qwen3.7-plus", name: "Go · Qwen 3.7 Plus", api: "anthropic-messages", reasoning: false, input: ["text"],
        cost: { input: 0.4, output: 1.6, cacheRead: 0.04, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768 },
      { id: "qwen3.8-max", name: "Go · Qwen 3.8 Max", api: "anthropic-messages", reasoning: false, input: ["text"],
        cost: { input: 2.0, output: 6.0, cacheRead: 0.25, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768 },

      // ── MiniMax 系列（Anthropic /messages 格式）──
      { id: "minimax-m3", name: "Go · MiniMax M3", api: "anthropic-messages", reasoning: false, input: ["text"],
        cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768 },
      { id: "minimax-m2.7", name: "Go · MiniMax M2.7", api: "anthropic-messages", reasoning: false, input: ["text"],
        cost: { input: 0.3, output: 1.2, cacheRead: 0.06, cacheWrite: 0 },
        contextWindow: 128000, maxTokens: 32768 },

      // ── GPT 5.6 Luna（OpenAI /responses 格式，原生 reasoning）──
      { id: "gpt-5.6-luna", name: "Go · GPT 5.6 Luna", api: "openai-responses", reasoning: true, input: ["text"],
        cost: { input: 0.2, output: 1.2, cacheRead: 0.02, cacheWrite: 0.25 },
        contextWindow: 272000, maxTokens: 32768 },
    ],
  });

  // ── /switch 命令 ───────────────────────────────────────────
  pi.registerCommand("switch", {
    description: "在 DeepSeek 直连 / OpenCode Go / Command Code 之间切换模型",
    getArgumentCompletions: (prefix) => PROVIDERS.flatMap(({ aliases }) => aliases)
      .filter((value) => value.startsWith(prefix)).map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      const model = await chooseModel(args.trim(), ctx);
      if (!model) return;
      const name = `${model.provider}/${model.id}`;
      if (await pi.setModel(model)) ctx.ui.notify(`已切换到 ${name}`, "info");
      else ctx.ui.notify(`切换失败：${name} 没有可用的 API Key`, "error");
    },
  });

  pi.registerCommand("health", {
    description: "检查各 provider 的认证与连通性",
    handler: async (_args, ctx) => {
      const results = await Promise.all(PROVIDERS.map((provider) => checkProvider(ctx, provider)));
      const report = [
        "🔍 Provider 健康检查\n", "▍凭据配置",
        ...results.map((r) => r.credential),
        "\n▍API 连通性", ...results.map((r) => r.connectivity),
        "  models 端点可达仅表示目录可访问，不代表凭据或套餐可推理。",
      ].join("\n");
      ctx.ui.notify(report, report.includes("❌") ? "warning" : "info");
    },
  });
}
