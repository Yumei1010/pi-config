/**
 * Command Chinese 指令汉化插件
 *
 * pi 指令保持英文原名，补全和 /all 中的说明文字汉化为中文。
 *
 * 1. 补全汉化：输入 / 时，命令补全列表中的每条说明替换为中文
 * 2. /all 命令：列出全部指令 + 中文说明一览（内置 + 扩展 + 模板 + skill）
 * 3. 自动汉化钩子：检测到新增插件注册的新指令时自动调用——
 *    - 新指令 description 本身是中文 → 直接采纳
 *    - 否则查用户配置 .pi/command-cn-map.json（{ "命令名": "中文说明" }）
 *    - 同时 emit "command-chinese:commands-updated" 事件（其他扩展可监听补充）
 *    - 仍无法汉化的新指令会一次性提示，可在用户配置文件中补充
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

/** 检测新指令的轮询间隔（毫秒） */
const POLL_INTERVAL_MS = 30_000;

// pi.getCommands() 不包含交互式内置命令，测试对照宿主的 BUILTIN_SLASH_COMMANDS。
const BUILTIN_CN_MAP = {
  model: "切换模型",
  settings: "设置",
  thinking: "设置思考等级",
  compact: "压缩上下文",
  tree: "会话树导航",
  new: "新会话",
  resume: "恢复/继续会话",
  fork: "分叉会话",
  clone: "克隆会话",
  name: "会话命名",
  session: "当前会话信息与统计",
  import: "导入并恢复 JSONL 会话",
  changelog: "更新日志",
  "scoped-models": "模型范围",
  login: "登录",
  logout: "登出",
  reload: "重载扩展/配置",
  quit: "退出",
  copy: "复制最后一条回复",
  export: "导出会话（HTML / JSONL）",
  share: "上传会话并返回查看链接",
  bug: "生成发给 pi 开发者的缺陷报告",
  trust: "保存项目信任决定",
  hotkeys: "查看当前生效的快捷键",
};

const DEFAULT_CN_MAP = new Map(Object.entries({
  ...BUILTIN_CN_MAP,
  // 本仓库自定义扩展
  memory: "项目记忆（两级记忆）",
  switch: "切换模型提供方",
  // Narumiruna 插件
  plan: "计划模式",
  btw: "临时提问，不写入主对话",
  caffeinate: "防休眠",
  subagents: "子代理管理",
  "wait-what": "暂停并请助手解释当前操作",
  // pi-web-access / pi-commandcode-provider / 其他
  "commandcode-refresh": "刷新 Command Code 模型目录",
  "commandcode-status": "查看 Command Code provider 诊断信息",
  "commandcode-quota": "查看 Command Code 账号用量与配额",
  "commandcode-endpoint": "为单个模型指定 Provider API 路由（auto/responses/chat-completions）",
  "commandcode-diagnostics": "生成可分享的 Command Code 诊断报告",
  "commandcode-zdr": "查看/切换零数据保留（ZDR）开关",
  websearch: "搜索网页并筛选结果",
  curator: "配置搜索结果整理流程",
  "google-account": "查看 Gemini Web 当前使用的 Google 账号",
  search: "浏览已保存的网页搜索结果",
  mcp: "MCP 服务器管理（内置）",
  llama: "管理 llama.cpp 路由模型",
}));

// ── 二级/三级指令（子命令/参数）→ 中文说明映射 ──────────────
// 键为 "命令名 子命令"，补全和 /all 共享同一份说明。
const SUB_CN_MAP: Record<string, string> = {
  // 内置 MCP 服务器管理（pi 0.99）
  "mcp login": "登录需要授权的 MCP 服务器",
  "mcp logout": "删除已保存的 MCP 凭据",
  "mcp reconnect": "重连 MCP 服务器",
  // plan 子命令
  "plan start": "启用计划模式（不发送提示词）",
  "plan show": "查看待确认/已保存/进行中的计划",
  "plan finalize": "请求生成完整计划",
  "plan implement": "实施已完成或已保存的计划",
  "plan save": "保存已完成的计划备用",
  "plan settings": "打开计划模式设置",
  "plan export": "导出计划为 Markdown 文件",
  "plan exit": "退出计划模式或清除当前计划",
  "plan off": "退出计划模式或清除当前计划（exit 别名）",
  "plan tools": "开始计划流程前选择可用工具",
  // caffeinate 子命令
  "caffeinate display": "保持系统与显示器不休眠",
  "caffeinate sleep": "保持系统不休眠，允许显示器休眠",
  "caffeinate status": "查看当前状态",
  "caffeinate mode": "选择保持唤醒模式",
  "caffeinate stop": "暂时释放防休眠",
  "caffeinate help": "查看命令用法",
  // subagents 子命令
  "subagents settings": "配置子代理用户设置",
  "subagents status": "查看生效的子代理设置",
  "subagents help": "子代理设置帮助",
  // memory 子命令
  "memory global": "全局记忆（跨项目）",
  "memory search": "按关键词检索项目和全局记忆",
  "memory global search": "只检索全局记忆",
  "memory explain": "解释记忆命中和注入取舍",
  "memory doctor": "只读检查记忆库和缓存",
  "memory stats": "会话检索、注入和索引用量",
  "memory library": "管理共享知识库",
  "memory library list": "列出当前项目的订阅",
  "memory library subscribe": "为当前项目订阅共享库",
  "memory library unsubscribe": "取消当前项目的共享库订阅",
  "memory library append": "向已订阅的共享库追加内容",
  "memory library manage": "管理已订阅共享库的条目和历史",
  "memory index": "增量整理项目和全局记忆索引",
  "memory index force": "强制重建当前模式的记忆索引",
  "memory save": "保存当前记忆",
  "memory compact": "压缩项目记忆",
  "memory clear": "清空项目记忆",
  "memory clear-global": "清空全局记忆",
  "memory entries": "按页查看记忆条目与 ID",
  "memory history": "查看记忆的本地版本",
  "memory diff": "比较历史版本与当前记忆",
  "memory restore": "预览并恢复记忆版本",
  "memory pin": "固定有效条目",
  "memory unpin": "取消固定条目",
  "memory verify": "标记条目已核实",
  "memory done": "标记条目已完成",
  "memory archive": "归档记忆条目",
  "memory activate": "恢复条目为有效状态",
  "memory supersede": "用新条目替代旧条目",
  "memory edit": "保留 ID 修改条目",
  "memory cloud": "云同步管理",
  "memory rag": "查看整理子任务、检索模式与切片入库状态",
  "memory rag index": "增量整理记忆切片与检索索引",
  "memory rag rebuild": "重建切片缓存与当前模式的索引",
  "memory cloud set": "配置云同步仓库",
  "memory cloud push": "推送记忆到云端",
  "memory cloud pull": "从云端拉取记忆",
  "memory cloud diff": "比较本地和云端记忆",
  "memory cloud conflicts": "查看同步冲突",
  "memory cloud resolve": "确认保留本地或云端版本",
  "memory cloud status": "云同步状态",
  "memory cloud on": "开启云同步",
  "memory cloud off": "关闭云同步",
  // switch 参数（cc/cco = 捆绑的 pi-commandcode-provider 注册的 commandcode provider）
  "switch ds": "切到 DeepSeek 直连",
  "switch go": "切到 OpenCode Go",
  "switch cc": "切到 Command Code",
  "switch cco": "切到 Command Code（cc 的别名）",
  "switch cc-oauth": "切到 Command Code（cc 的别名）",
  "switch commandcode": "切到 Command Code",
  "switch deepseek": "切到 DeepSeek 直连",
  "switch opencode-go": "切到 OpenCode Go",
  "switch opencode": "切到 OpenCode Go（go 的别名）",
  "commandcode-plan refresh": "重新探测套餐内可用模型",
  "commandcode-plan list": "列出快照中的可用模型和不可用原因",
  // commandcode-* 子命令（pi-commandcode-provider）
  "commandcode-endpoint <model-id> auto": "恢复该模型的目录路由",
  "commandcode-endpoint <model-id> responses": "该模型改走 OpenAI Responses 通道",
  "commandcode-endpoint <model-id> chat-completions": "该模型改走 Chat Completions 通道",
  "commandcode-zdr on": "开启零数据保留（写入 agent settings.json）",
  "commandcode-zdr off": "关闭零数据保留（CMD_ZDR 环境变量优先）",
};

const hasCjk = (s: string) => /[\u4e00-\u9fff]/.test(s);
const baseName = (name: string) => name.replace(/:\d+$/, "");

/** Pi 在原说明前拼入参数提示和来源。来源放到末尾，避免长仓库地址挤掉中文说明。 */
function commandDescription(description: string | undefined, cn: string): string {
  if (!description || description === cn) return cn;
  // 扩展和提示模板：[u]、[p]、[t] 或 [u:git:…]、[p:npm:…]。
  const tagged = /^(?:(.+? — ))?(\[[upt](?::[^\]]+)?\])(?=\s|$)/.exec(description);
  if (tagged) return `${tagged[1] ?? ""}${cn} ${tagged[2]}`;
  // 内置命令无来源标记，如 <provider/model> — Select model。
  return (/^<[^>]+> — /.exec(description)?.[0] ?? "") + cn;
}

/** 查找子命令/参数的中文说明（支持多级，如 "memory cloud push" 逐级回退） */
function lookupSubCn(cmdName: string, arg: string, description?: string): string | undefined {
  const parts = arg.trim().split(/\s+/).filter(Boolean);
  // 服务器名候选的说明是动态状态，保留不认识的状态，不能覆盖成登录或重连说明。
  if (cmdName === "mcp" && parts.length > 1) return translateMcpState(description);
  // 只在候选没有独立说明时回退到上级子命令。
  for (let i = parts.length; i > 0; i--) {
    const cn = SUB_CN_MAP[`${cmdName} ${parts.slice(0, i).join(" ")}`];
    if (cn || description) return cn;
  }
  return undefined;
}

/**
 * MCP 服务器状态文本 → 中文。
 *
 * `/mcp login|logout|reconnect <server>` 的服务器名补全说明由 pi 内置 MCP 扩展的
 * describeState() 生成，形如：
 *   disabled / starting / needs sign-in / connecting… / disconnected
 *   failed: <错误首行> / connected · 46 tools · resources
 * 这些字符串不在插件命令表里，只能在补全阶段换算。
 */
function translateMcpState(desc: string | undefined): string | undefined {
  const text = desc?.trim();
  if (!text) return undefined;
  switch (text) {
    case "disabled": return "已禁用";
    case "starting": return "启动中";
    case "needs sign-in": return "需要登录";
    case "connecting…":
    case "connecting...": return "连接中…";
    case "disconnected": return "已断开";
    case "not connected": return "未连接";
  }
  if (text === "failed" || text.startsWith("failed:")) {
    const detail = text.slice("failed".length).replace(/^:\s*/, "");
    return detail ? `连接失败：${detail}` : "连接失败";
  }
  const m = /^connected(?:\s*·\s*(\d+)\s+tools?)?(?:\s*·\s*(?:(\d+)\s+)?resources?)?$/.exec(text);
  if (!m) return undefined;
  const parts = ["已连接"];
  if (m[1]) parts.push(`${m[1]} 个工具`);
  if (m[2]) parts.push(`${m[2]} 个资源`);
  else if (text.endsWith("resources")) parts.push("支持资源");
  return parts.join(" · ");
}

export default function (pi: ExtensionAPI) {
  // 动态翻译按完整调用名存储，避免 foo:1 / foo:2 或 plan / skill:plan 串用说明。
  const translations = new Map<string, string>();
  function lookupCn(name: string): string | undefined {
    return translations.get(name) ?? DEFAULT_CN_MAP.get(baseName(name));
  }

  // 已知命令集合（用于检测新增指令）
  const known = new Set<string>();
  // 同一会话的 session_start、resources_discover 和 /all 共用一次读取。
  let userMap: Promise<Map<string, string>> | undefined;
  // 新指令轮询定时器（每次会话启动重建，结束时清除）
  let pollTimer: ReturnType<typeof setInterval> | undefined;

  // ── 加载用户配置 .pi/command-cn-map.json ──────────────────
  async function loadUserMap(cwd: string): Promise<Map<string, string>> {
    try {
      const raw = await readFile(join(cwd, CONFIG_DIR_NAME, "command-cn-map.json"), "utf-8");
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
      return new Map(Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
    } catch {
      return new Map();
    }
  }

  // ── 自动汉化钩子：检测新指令并采纳中文说明 ────────────────
  async function checkNewCommands(ctx: Pick<ExtensionContext, "cwd" | "ui">) {
    try {
      const pending = (userMap ??= loadUserMap(ctx.cwd));
      const mapping = await pending;
      if (pending !== userMap) return; // 已切换会话，旧读取结果作废。

      // 等配置就绪后再检查和登记，避免多个并发检测重复发送同一批指令。
      const news = pi.getCommands().filter((c) => !known.has(c.name));
      if (news.length === 0) return;
      const untranslated: string[] = [];
      for (const cmd of news) {
        known.add(cmd.name);
        if (DEFAULT_CN_MAP.has(cmd.name)) continue;
        const base = baseName(cmd.name);
        const desc = cmd.description ?? "";
        const cn = hasCjk(desc) ? desc : mapping.get(cmd.name) ?? mapping.get(base)
          ?? mapping.get(base.replace(/^(skill|template):/, ""));
        if (cn) translations.set(cmd.name, cn);
        else if (!DEFAULT_CN_MAP.has(base)) untranslated.push(cmd.name);
      }

      // 钩子：通知其他扩展有新指令
      pi.events.emit("command-chinese:commands-updated", {
        commands: news.map((c) => ({ name: c.name, description: c.description ?? "" })),
        untranslated,
      });

      // 提示无法自动汉化的新指令（每个命令只提示一次）
      if (untranslated.length > 0) {
        ctx.ui.notify(
          `检测到新指令未汉化：${untranslated.join("、")}。可在 .pi/command-cn-map.json 中添加中文说明：{ "${untranslated[0]}": "中文说明" }`,
          "info",
        );
      }
    } catch { /* ignore */ }
  }

  // ── 1. 补全汉化：装饰内置补全结果 ─────────────────────────
  // session_shutdown 在模块加载时注册一次即可：放到 session_start 里会每开一个会话就往
  // runner 的处理器列表里追加一条，长期使用（/new、/resume、/fork、/reload）会不断膨胀。
  pi.on("session_shutdown", () => {
    userMap = undefined;
    if (pollTimer !== undefined) {
      clearInterval(pollTimer);
      pollTimer = undefined;
    }
  });

  pi.on("session_start", (_event, ctx) => {
    known.clear();
    userMap = undefined;
    translations.clear();
    // 立即检测一次 + 定时轮询新增插件指令
    void checkNewCommands(ctx);
    if (pollTimer !== undefined) clearInterval(pollTimer);
    pollTimer = setInterval(() => void checkNewCommands(ctx), POLL_INTERVAL_MS);
    pollTimer.unref();

    ctx.ui.addAutocompleteProvider((current) => ({
      triggerCharacters: current.triggerCharacters,
      async getSuggestions(lines, line, col, options) {
        const beforeCursor = (lines[line] ?? "").slice(0, col).trimStart();
        const base = await current.getSuggestions(lines, line, col, options);
        if (!base || !base.items.length || options?.force || !beforeCursor.startsWith("/")) return base;
        // CombinedAutocompleteProvider 的命令名和参数 value 都不带斜杠。
        // 命令名的 prefix 含 "/"，参数的 prefix 则是首个空格后的全部文本。
        const space = beforeCursor.indexOf(" ");
        const cmdName = space < 0 ? undefined : baseName(beforeCursor.slice(1, space));
        const prefix = space < 0 ? beforeCursor : beforeCursor.slice(space + 1);
        if (base.prefix !== undefined && base.prefix !== prefix) return base;
        if (space >= 0 && (prefix.startsWith("@") || prefix.startsWith("#") || current.triggerCharacters?.includes(prefix[0]))) {
          return base;
        }
        const items = base.items.map((item) => {
          if (cmdName !== undefined) {
            const subCn = lookupSubCn(cmdName, item.value, item.description);
            if (subCn) return { ...item, description: subCn };
            return item;
          }
          const cn = lookupCn(item.value.replace(/^\//, ""));
          if (!cn) return item;
          return { ...item, description: commandDescription(item.description, cn) };
        });
        return items.every((item, i) => item === base.items[i]) ? base : { ...base, items };
      },
      applyCompletion(lines, line, col, item, prefix) {
        return current.applyCompletion(lines, line, col, item, prefix);
      },
      shouldTriggerFileCompletion(lines, line, col) {
        return current.shouldTriggerFileCompletion?.(lines, line, col) ?? true;
      },
    }));
  });

  // /reload 时立即重新检测（resources_discover 在 reload 后触发）
  pi.on("resources_discover", (_event, ctx) => {
    void checkNewCommands(ctx);
  });

  // ── 2. /all：全部命令 + 中文说明一览 ──────────────────────
  pi.registerCommand("all", {
    description: "列出全部指令及中文说明（/all command）",
    handler: async (_args, ctx) => {
      // 展示前先做一次检测，确保新指令也纳入
      await checkNewCommands(ctx);

      const lines: string[] = [];
      lines.push("📋 全部指令一览（指令为英文，说明为中文）\n");

      lines.push("▍内置指令");
      for (const [name, cn] of Object.entries(BUILTIN_CN_MAP)) {
        lines.push(`  /${name} — ${cn}`);
      }

      const commands = pi.getCommands();
      const ext = commands.filter((c) => c.source === "extension");
      if (ext.length > 0) {
        lines.push("\n▍扩展指令");
        for (const cmd of ext) {
          const base = baseName(cmd.name);
          const cn = lookupCn(cmd.name) ?? cmd.description ?? "";
          lines.push(`  /${cmd.name} — ${cn}`);
          // 展示该命令的二级/三级指令中文说明
          for (const [key, subCn] of Object.entries(SUB_CN_MAP)) {
            if (key.startsWith(`${base} `)) {
              lines.push(`    ${key.slice(base.length + 1)} — ${subCn}`);
            }
          }
        }
      }
      const templates = commands.filter((c) => c.source === "prompt");
      if (templates.length > 0) {
        lines.push("\n▍提示模板");
        for (const cmd of templates) {
          const cn = lookupCn(cmd.name) ?? cmd.description ?? "";
          lines.push(`  /${cmd.name} — ${cn}`);
        }
      }
      const skills = commands.filter((c) => c.source === "skill");
      if (skills.length > 0) {
        lines.push("\n▍技能");
        for (const cmd of skills) {
          const cn = lookupCn(cmd.name) ?? cmd.description ?? "";
          lines.push(`  /${cmd.name} — ${cn}`);
        }
      }

      const report = lines.join("\n");
      const shown = report.length > 3500 ? report.slice(0, 3500) + "\n…（已截断）" : report;
      ctx.ui.notify(shown, "info");
    },
  });
}
