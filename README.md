# Pi 开发环境配置

本仓库是一个 **pi package**：6 个自定义插件 + 8 个依赖插件捆绑发布，一条命令在新电脑上复刻完整 Pi 编码助手配置。

## 安装

前置要求：已安装 Node.js（≥ 22.19，pi 0.99 的要求）、git、[pi](https://github.com/earendil-works/pi-coding-agent)。

```bash
pi install git:github.com/Yumei1010/pi-config
```

pi 会克隆本仓库并自动 `npm install` 安装全部捆绑依赖（版本由 package.json 精确锁定，传递依赖由 package-lock.json 锁定）。装完启动 `pi`，输入 `/reload` 即可。

也可以用脚本（额外自动完成旧版迁移）：

```bash
./install.sh    # macOS/Linux
.\install.ps1   # Windows
```

## 更新

```bash
pi update --extensions   # 拉取本仓库最新提交并重装依赖
```

## 自定义插件

| 插件 | 功能 | 文档 |
|------|------|------|
| **minimal-statusline** | 极简多彩状态栏（模型/上下文/Token/费用/缓存命中） | [README](extensions/minimal-statusline/README.md) |
| **commandcode-plan** | Command Code 套餐过滤：模型列表只留当前套餐可用的模型 | [README](extensions/commandcode-plan/README.md) |
| **provider-switch** | DeepSeek / OpenCode Go / Command Code 模型切换 | [README](extensions/provider-switch/README.md) |
| **project-memory** | 两级记忆知识库 + 模型协作切片 + SQLite 入库 + BM25（可选向量混合检索） + GitHub 私有仓库云同步 | [README](extensions/project-memory/README.md) |
| **command-chinese** | 指令说明汉化 + /all 指令一览 | [README](extensions/command-chinese/README.md) |
| **session-auto-name** | 自动提取首条消息作为会话名称 | [README](extensions/session-auto-name/README.md) |

### 项目级技能（不在本包内）

`gframework-conventions`（GFramework Godot C# 规范审查）不是全局插件，而是**项目级技能**，放在使用它的两个仓库里（`Twenty-four`、`My-GFramework-Godot-Template`）：

```
.claude/skills/gframework-conventions/
├── SKILL.md                     规范流程 + 规则速查表
└── scripts/review.mjs           确定性静态规则引擎（原 conventions-review 扩展移植，零依赖）
```

技能放 `.claude/skills/` 而非 `.pi/skills/`：前者可随仓库提交、Claude Code 也能直接用；仓库 `.gitignore` 里 `.pi/` 是忽略的（仅用 `!.pi/settings.json` 反向放行），而项目下的 `.pi/settings.json` 内容是 `{"skills": ["../.claude/skills"]}`，把 pi 指过去。项目级技能需该仓库被信任（`pi -a` 或启动时确认）。

> 为什么不是插件：这套规则只对 GFramework 风格项目成立（原扩展在自己的 README 里也这么写）。做成插件时，工具 schema + 提示词条目在每个项目、每轮对话都要占上下文，而且规则副本会与仓库 `CONVENTIONS.md`（权威版本，498+ 行）逐渐漂移。做成技能后常驻上下文只剩 name+description，正文按需加载。

## 捆绑依赖插件

- 6 个 Narumiruna 插件：plan-mode / subagents / retry / btw / caffeinate / wait-what
- pi-web-access（含动态工具激活，见下）
- pi-commandcode-provider（Command Code 的 provider，见下方「Command Code 接入」）

依赖版本在 `package.json` 中精确锁定。升级方式：改版本号 → `npm install` → 提交推送 → 各机器执行 `pi update --extensions`。

### 已移除的依赖插件（2026-09-30 / 2026-12-16）

插件去留**用数据说话**：扫 `~/.pi/agent/sessions/**/*.jsonl` 统计工具调用（93 个会话文件；2026-12-16 复核时 53 个为 2026-10-01 之后）。注意两类无法从会话里量出来，不能只凭「0 次调用」砍：**斜杠命令**（pi 不把命令名写进 session）与**事件型插件**（retry / caffeinate / 状态栏）。

| 已移除 | 理由 |
|---|---|
| `@narumitw/pi-goal` | 全历史 **0 次** goal 工具调用；`pi-goal.json` 里 `toolVisibility: "always"` 让 3 个工具**每轮常驻**上下文 |
| `@narumitw/pi-firecrawl` | 6 个工具 0 次调用；本机**没有** `FIRECRAWL_API_KEY` → 工具实际不可用，纯占上下文 |
| `@narumitw/pi-google-genai` | 3 个工具 0 次调用；无 `pi-google-genai.json` / `GEMINI_API_KEY` → 不可用 |
| `@narumitw/pi-github-pr` | 全历史 0 次调用（命令型，无上下文开销，但也不维护了） |
| `pi-mcp-adapter` | `mcp`/`mcpScript` 全历史 **1 次**调用；从未配过 MCP 服务器；pi 0.99 内置 `/mcp` + `mcp.json` 已覆盖普通用法（连带 `mcp-scripting` skill 一并移除） |
| `@narumitw/pi-sync` | 本机从未配置同步（无 `~/.pi/agent/pi-sync.json`），却每次会话启动刷 `pi-sync recovery required: Synchronization engine host is not configured.`：0.65.0 的 daemon 引擎宿主是**模块级单例**（`dist/daemon/dist/engine/host.js` 的 `let host`），而 pi 用 `createJiti(..., { moduleCache: false })` 加载扩展，同一 `.js` 被再次 import 会重新求值 ⇒ 工厂配置的实例 #1 与后续动态 chunk 拿到的实例 #2 不是同一个，`engineHost()` 直接抛错（已用 pi 的 jiti 配置实测复现：同一进程内 `host.js` 被执行 3 次、第二个实例 `getEngineRoot()` 抛该错） |
| `@narumitw/pi-lsp`（2026-12-16） | 全历史 **4 次** `lsp_diagnostics` 调用，结果全是 `Skipped unavailable default LSP server(s): biome, ty, ruff, …`（本机未装任何语言服务器），`lsp_fix` 从未调用；两个工具却每轮常驻上下文。无 `lsp` 配置文件、无有效输出 |
| `@narumitw/pi-chrome-devtools`（2026-12-16） | 全历史 **0 次**真实使用（所有 `chrome_devtools` 字符串都来自扩展启动时的 activation-provenance 记录与统计脚本自身），无 Chrome 调试配置；删掉省包体与启动加载 |

保留：web-access（42 次）、subagents（21 次）、plan-mode（83 条 `plan-mode-state` 条目 ⇒ 在用）、commandcode-provider（provider 本身）、btw / wait-what / retry / caffeinate（命令或事件型，无法测量且无每轮开销）。

### 与 pi 内置能力的重叠

pi 0.99 把 MCP、codemode（模型写 JS 批量调工具）、tool search 做成了**内置扩展**（`builtin:mcp` / `builtin:codemode` / `builtin:tool-search`，可用 `-builtin:<name>` 或 `pi config` 关掉）；pi 1.1 又加了 `--tools +name/-name`（在默认选择上增减而非替换）。相关影响：

- **内置 MCP 已能代替 pi-mcp-adapter**：配 `~/.pi/agent/mcp.json`（或项目 `.pi/mcp.json`）后用 `/mcp` 管理、`pi mcp add|remove|list|login|logout` 命令行管理；服务器工具暴露成 `mcp__<server>__<tool>`，可用 `exposure` 控制何时进上下文，需要批量调用时用内置 codemode。上游适配器（3.x）自己也改用自己的 `mcp-adapter.json`、命令改叫 `/mcp-adapter`，就是为了和内置 MCP 共存——本仓库不再捆绑它。
- **pi-web-access 0.30+** 默认改成「动态工具激活」：新会话只暴露一个 `web_enable`，模型调用后才出现 `web_search` / `fetch_content` / `source_check` 等（节省每轮上下文）。想回到「一开始就全量可用」，在 `~/.pi/agent/web-search.json` 写 `{ "toolActivation": "eager" }` 并重启 pi。
- **工具暴露方式（`exposure`）**：pi 0.99+ 扩展可让工具不直接声明给模型，而是走 `codemode` / `deferred` / `hidden`（chrome-devtools 0.54 曾默认 `codemode`，该插件已于 2026-12-16 移除）。兼容此模式的通用设置是 `settings.json` 的 `{ "defaultTools": ["+codemode"] }`（本机已配，顺带解锁 MCP）。
- 本仓库其余插件（plan-mode / subagents / web-access / commandcode-provider）仍直接声明工具。

### 已配置的 MCP 服务器（2026-10-08）

只有一个，写在用户级 `~/.pi/agent/mcp.json`（凭据不进仓库）：

| server | 传输 | 认证 | exposure |
|---|---|---|---|
| `github` | 远程 streamable HTTP `https://api.githubcopilot.com/mcp/` | `Authorization` 由 `!` 命令**运行时**现取 git 凭据管理器里的 token | `codemode`（46 个工具不占每轮上下文） |

```json
"Authorization": "!echo Bearer $(printf 'protocol=https\\nhost=github.com\\n\\n' | git credential fill 2>/dev/null | sed -n 's/^password=//p')"
```

- **为什么不用 OAuth**：`pi mcp login github` 直接失败 —— `Authorization server does not support dynamic client registration`。GitHub 远程 MCP 不支持 DCR，pi 只走 DCR / 预注册 client，所以只能走 PAT 路线。
- **为什么不写死 token**：`headers` / `env` 的值可以是**整条** `!command`（pi 用 `getShellConfig()` 起的 shell，Windows 上优先 Git Bash），每次连接实时现取 GCM 凭据；撤销 GCM 凭据即失效，仓库与 `mcp.json` 里都不落秘密。
- **GCM token 作用域**：`gho_`（OAuth 应用 token），scopes `gist, repo, workflow`；实测够用（46 工具、`get_me` 正常）。
- **验证**：`pi mcp list` → `connected, 46 tools`；headless 冒烟 `pi --print "... mcp__github__get_me ..."` → 返回登录名。
- **加/改服务器后要 `/reload`**（或重开 pi），当前会话不会自动出现 `mcp__github__*`；`mcp__github__*` 只在 codemode 脚本里可达，直接调用需先 `searchTools('github')` 或 `describeNamespace('mcp__github')`。
- `gh auth token` 是更干净的取法，但本机 gh 未登录；登录后可换成 `"!echo Bearer $(gh auth token)"`。
- **汉化范围**：`/mcp` 的补全说明（含服务器名状态文本）已在 command-chinese 里汉化；`/mcp` 交互菜单的按钮文字与工具自身的 description 改不了（详见 [command-chinese README](extensions/command-chinese/README.md#说明)）。

### pi 1.x 的行为变化

- **TUI 默认全屏**（1.0.0 起）：想保留终端正常 scrollback 就把 `tuiMode` 设成 `"regular"`（本机 settings 早已显式写 `fullscreen`，无需改动）。
- `--provider` 不带 `--model` 不再静默忽略，而是直接报错；`--tools` / `--exclude-tools` 支持 `*` 通配，并新增 `--no-mcp`。
- `pi update` 在 npm 全局安装下会建议迁移到 pi.dev 的 managed 安装（会把依赖钉死）；另，pi 1.0.1 起发布包不再带 `npm-shrinkwrap.json`。
- 新扩展 API（`pi.registerToolRenderer()`、工具渲染上下文的 `durationMs`/`outputPad`、`agent_settled` 的 `aborted`）都是附加式，本仓库现有插件不受影响。
- **`before_agent_start` 变成联合类型**（1.2.0）：除用户 prompt（`messageType: "user"`，带 `prompt`/`images`）外，`pi.sendMessage(..., { triggerTurn: true })` 触发的运行也会发这个事件（`messageType: "custom"`，带 `message`、**没有 `prompt`**）。只处理用户输入的 handler 必须先判 `event.messageType === "user"`，否则读 `event.prompt` 会取到 `undefined`（类型上也会报错）；`session-auto-name` 已加此保护。
- **主题 schema 改为已发布地址并收紧校验**（1.2.0）：`$schema` 应写 `https://pi.dev/schemas/theme.schema.json`，且**启动时加载的主题也走同一套校验**（以前只有 `/reload` 才校验）。主题是 strict 的：顶层字段与 `colors`/`export` 的 token 都不接受未知项，可复用颜色一律放 `vars`。本仓库 yumei 主题已换新 schema 地址，并用 pi 自带的 `schemas/theme.schema.json` 验证通过。
- 其余 1.2.0 变化对本仓库无影响（codemode 声明展示输入约束与 `@` 默认值、codemode 行显示耗时、`pi mcp list --json` 改成报 `resources: true`、OpenRouter 按 key 列模型、压缩摘要不再带 thinking 块）。
- **1.3.0 对本仓库无破坏性影响**：新增 `sessionShareDestination` 设置（`/share` 上传目的地可选 `auto`/`gist`/`radius`）；`--model` 重名时优先选**有凭据**的 provider；恢复会话时会保留会话中激活的工具（`--tools +name`/`-name` 叠加在恢复结果上）；切换模型时丢弃旧模型的 thinking 块。插件侧只受影响的是计划模式：`before_agent_start` 的 `messageType === "custom"` 运行需早退，`@narumitw/pi-plan-mode` 0.59.4 已修，本仓库已随升级收录。
- **1.4.0 对本仓库无影响**：`generateSummary()` 的 `reserveTokens` 参数作废（摘要改用模型输出上限）；`before_provider_headers` 不再看到 OpenRouter/NVIDIA/OpenCode 归因头；codemode 两个 worker 都忙时改为排队等待 60 秒（`PI_CODEMODE_MAX_WORKERS` 可调）。
- **工具参数校验换成 `@earendil-works/pi-schema`**（1.5.0 破坏性）：TypeBox 里超出 JSON Schema 的玩法对工具参数一律失效——`Type.Refine()` 不再执行，`Type.BigInt()` / `Type.Undefined()` / `Type.Void()` / `Type.Codec()` 会拒绝所有参数，`Format.Set()` 注册的格式不校验；需要这类约束就在 `execute()` 里自己检查。本仓库 5 个扩展只用普通 `Type.Object` / `StringEnum`，不受影响。
- **`StringEnum` 的静态类型会退化**（1.5.x 起）：`@earendil-works/pi-ai` 的 `StringEnum()` 现在返回 pi-schema 的 `Schema<T>`，嵌进 TypeBox 的 `Type.Object` 后 `Static` 推断成 `{}`（运行期 schema 仍是 `{type:"string",enum:[…]}`，发给模型的没变）。`project-memory` 因此在读 `params.section` 的地方断言成 `(typeof SECTIONS)[number]`；写新工具时同样要补一句断言。另：pi-ai 不再 re-export TypeBox，扩展里继续 `import { Type } from "typebox"`。
- **1.5.1 的两处破坏性**：`GrepOperations.readFile` 不再用于上下文行（字段保留但废弃，需要远端搜索就覆盖 grep 的 `execute()`）；OpenAI 兼容模型在「会话用过工具、但当前把工具全关」时不再发送 `"tools": []`（vLLM 0.20+ 会因此 400），需要旧行为的代理在 `models.json` 里设 `compat.requiresToolsWithToolHistory`。同一版本里 `cacheWarming` 默认从 `streaming` 改为 `idle`；Anthropic 直连默认启用 message threads（Command Code 是自定义 baseUrl，不受影响）。
- **1.6.0 的破坏性只影响扩展组件**：`render()` 现在返回 `readonly string[]`，`Container` 在子节点未变时会**返回同一个缓存数组**——就地修改渲染结果（含 `Container` 子类里的 `super.render()`、嵌入组件的输出）必须先复制。本仓库 5 个扩展都没用组件 API（`minimal-statusline` 里的 `render()` 是自己的内部函数），不受影响。其余变化：`find` 的路径模式改为相对搜索目录（`src/*.ts` 不再匹配 `pkg/src/a.ts`）；Anthropic message threads 扩展到任何 baseUrl 在 api.anthropic.com 的 provider；`openai`/`azure`/`openai-codex` 默认模型换成 `gpt-6.2-sol`（新增 `gpt-6.2-astra`，两者都不支持 thinking `off`）；llama.cpp 扩展默认端口改 9931。
- **1.7.0–1.9.1 只有一处需要留意**：1.8.0 起 `getShellConfig()` 在 Windows Git Bash 下返回 `commandTransport: "env"`，扩展 spawn 时要把命令放进 `SHELL_COMMAND_ENV_VAR` 指定的环境变量、而不是拼进 `args`（照旧拼会直接报错）。本仓库扩展全部用 `node:child_process` 的 `execFile("git", …)` 直连（`extensions/project-memory/lib/sync.ts`、`extensions/commandcode-plan`），不经过 shell transport，不受影响。同版本还改了 `SessionManager.open(path)` 不带 `sessionDir` 时 `/new`、`/fork`、`/clone` 落到会话 cwd 的默认目录（本仓库未调用），并把 `openrouter-images` 重命名为 `openrouter-chat-images`（本仓库不用 OpenRouter 图片模型）。1.7.0 移除了安装遥测设置（`getEnableInstallTelemetry`/`setEnableInstallTelemetry`/`PI_TELEMETRY`）和 `showCacheMissNotices`（拆成 `notices.*` 四项），本仓库均未引用。1.9.0 起 codemode 描述缩短、新增 `api()` 查询与 `pi.getAllTools()` 的 `outputSchema`，属附加变化。
- **1.10.0**：`codemode` 的 `reachesTools` 不再返回任何工具（扩展若在 `tool_call` handler 里晚注册工具，需改用 `pi.registerPendingNamespace()` 声明）；codemode 脚本不再开机就等 MCP 服务器（改为 pending namespace，只等真正命名到的服务器）；regular 模式长 transcript 渲染提速。本仓库未用 `reachesTools`、没注册延迟工具，无影响；typebox 仍为 1.3.27。

### 刻意锁定不升级的依赖

- **`@narumitw/pi-subagents` 锁在 1.0.2**。上游 2.x/3.x 是推倒重写：`subagent_auto`（自主工作流规划）在 2.0 被移除，3.0 起只剩 `subagent_spawn/inspect/cancel/wait/send` 五个工具并删掉 `/subagents` 命令，`subagent`（workflow / panel / verifiedExecution）、`subagent_consult`、`subagent_mailbox`、`subagent_manage` 全部消失。本环境依赖 1.0.2 的委派套件，所以在升级前先对比工具表，别只看 `npm outdated` 的版本号。
  - **1.0.2 在 pi 0.99 上仍然可用**（2026-09-30 复核）：源码未用已删除的 `shouldStopAfterTurn`，也没再赋值 `agent.state.messages`，而是用 `SessionManager.inMemory`，监听的事件（`agent_settled` / `agent_start` / `context` / `model_select` / `session_*` / `tool_result`）在 0.99 全部健在；实测工具套件正常注册。
  - **2026-11-20 再复核（pi 1.6.0 / subagents 4.1.0）**：结论不变。1.x 就到 1.0.2，2.x 换成 `subagent_await`/`subagent_peer` 并去掉阻塞式 `subagent`，3.0 起自述「legacy retained follow-ups、`subagent_mailbox`、`subagent_consult`、custom agent catalogs、advanced orchestration 均无替代方案」，连 `~/.pi/agent/agents/*.md` 里的自定义代理都不再支持；4.0 又把 `tools` 改成按名字精确选（省略 `tools` 等于不给任何内置工作工具）。保持 1.0.2。
  - **2026-12-11 再复核（pi 1.9.1 / subagents 4.2.0）**：结论仍是不升。`pi --list-models --offline` 启动无报错，当前会话的工具表里 `subagent`、`subagent_auto`、`subagent_consult`、`subagent_mailbox`、`subagent_manage`、`subagent_spawn` 全套委派工具都在；源码未用 `getShellConfig`，也没有 1.7–1.9 的其他变更点。

### Command Code 接入

Command Code 只有一条接入路径：**pi-commandcode-provider** 注册的 provider id `commandcode`（上游维护的模型目录，0.8.10 快照 115 个；本机 `--list-models` 可见 **72 个**——套餐过滤后的数量，见下节）。用 `/login` 选 Command Code 走 OAuth，或设 `COMMAND_CODE_API_KEY`。

> 0.8.0 是破坏性版本：`403 upgrade_required` 不再回退到 `/alpha/generate`，只走 Provider API（GOAT / Pro / Max 套餐都带 Provider API 权限），请求级超时与重试交给 pi 宿主；同时新增 `/commandcode-endpoint <模型id> auto|responses|chat-completions`（按模型固定走哪条 wire，存 `commandcode-routing.json`）和 `/commandcode-diagnostics`（可分享的诊断报告，只含状态与耗时、不含 prompt/凭据）。
>
> `403` 有三族，都不是 pi/插件的 bug：`MODEL_NOT_IN_PLAN`（套餐不含该模型，报文本会写需要 Pro/Max/Provider 哪一档）、`upstream_refused`（过了套餐门但被上游供应商拒，**不计费**，多数是瞬时，重试即可；`claude-sonnet-5-5`/`claude-haiku-5-5` 是 CC 侧漏了套餐门导致永久落空）、`model_region_unavailable`（区域不可用）。pi 的重试模式表不含 `refused`，所以这类 403 不会自动重试。

推荐默认模型：`commandcode` / `deepseek/deepseek-v4.1-flash`（旧的 `deepseek-v4.1-flash-expires-on-0910` 预览模型已随 DeepSeek 正式版发布而弃用）。

> 早期 `provider-switch` 里还手写过一套 `command-code` provider（21 个模型 + 静态清单）。它与 `commandcode` 指向**同一个上游**（`api.commandcode.ai/provider/v1`），却各自维护模型清单，既重复又容易混淆，且连接不稳——已于 2026-09-16 删除，`/switch cc`、`/switch cco`、`/switch commandcode` 现在都指向 `commandcode`。
>
> 状态栏不再显示订阅配额（2026-11 移除）。alpha 配额端点结构反复变动，维护成本高于收益；需要看配额就用 `/commandcode-quota`（provider 扩展自带的完整看板：套餐、credits、5h/周窗口、API key 名）。

### Command Code 套餐过滤（commandcode-plan）

`/provider/v1/models` 返回的是**全部** 115 个模型，与套餐无关；套餐外模型只在真正推理时回 `403 MODEL_NOT_IN_PLAN`。pi 的模型选择器没有「隐藏模型」能力（`models.json` 只能覆盖、不能删），所以由 `extensions/commandcode-plan` 在 provider 注册**之前**换掉目录：

1. 读可用性快照 `~/.pi/agent/commandcode-available.json`（`scripts/commandcode-plan-probe.mjs` 生成的探测结果）
2. 拉一次公开模型目录（该端点不需要鉴权），只保留快照里 `ok` 的模型
3. 把过滤后的目录写进 `COMMANDCODE_MODELS_URL`（`data:` URL）**并**重写 provider 的模型缓存——provider 冷启动先读缓存注册，后台 refresh 再从 `data:` URL 取，两条路径都是过滤后的列表

刷新快照：`/commandcode-plan refresh`（或 `node scripts/commandcode-plan-probe.mjs`），然后 `/reload`。探测对每个模型发一个 `max_tokens=16` 的最小请求，6 路并发、全量约 30–60 秒；403 不计费，通过的请求成本可忽略。

本机 2026-12-16 快照：**72 / 115 可用**。其余分族：19 个 `Pro 以上`、11 个 `Provider 以上`、2 个 `Max 以上`、4 个 400、2 个 404、2 个 403、1 个 503、1 个 `upstream_refused`、1 个区域不可用。

注意：
- `/commandcode-status` 的 `endpoint:` 行会显示 `data:application/json;base64,…` 前缀（provider 的红版权仅脱敏 host/path），属预期；看过滤结果用 `/commandcode-plan`。
- 快照缺失/不合法，或你自己设了 `COMMANDCODE_MODELS_URL`（镜像/代理）时，本扩展不做任何事，退回显示全部模型。
- 快照超过 14 天后 `/commandcode-plan` 会提醒重新探测（换套餐后会变）。

## 指令速查

### 自研插件指令

| 命令 | 功能 |
|------|------|
| `/switch [ds\|go\|cc\|provider/model]` | 切换模型提供方（`cc`/`cco`/`commandcode` 都是 Command Code） |
| `/health` | 检查各 provider 的凭据配置与 API 连通性 |
| `/commandcode-quota` | 查看 Command Code 账号用量与配额（Provider API 版） |
| `/commandcode-status` | 查看 Command Code provider 诊断信息 |
| `/commandcode-diagnostics` | 生成可分享的 Command Code 诊断报告（耗时/状态，不含内容） |
| `/commandcode-endpoint <模型id> <auto\|responses\|chat-completions>` | 固定单个模型走的 Provider API 通道 |
| `/commandcode-zdr [on\|off]` | 零数据保留开关（0.8.7 起；写 agent 目录 settings.json，`CMD_ZDR` 环境变量优先） |
| `/commandcode-plan [refresh\|list]` | 查看/重新探测套餐可用模型（决定模型列表显示哪些） |
| `/commandcode-refresh` | 刷新 Command Code 模型目录 |
| `/memory [global\|search <关键词>\|index\|<章节>\|save\|compact\|clear\|cloud …]` | 记忆概览/检索/语义索引/单节展开/保存/压缩 + 云同步 |
| `/all` | 全部指令 + 中文说明一览 |

> 项目级技能用 `/skill:gframework-conventions` 调用（仅在上方那两个 GFramework 仓库内可用）。

### 常用内置指令

| 命令 | 功能 |
|------|------|
| `/model` | 切换模型（仅模型，不含 provider） |
| `/thinking` | 设置思考等级 |
| `/session` | 当前会话信息与统计 |
| `/mcp` | MCP 服务器管理（pi 0.99 内置；`/mcp login\|logout\|reconnect <server>`） |
| `/bug` | 生成发给 pi 开发者的缺陷报告（转储已脱敏诊断） |
| `/resume` | 浏览历史会话 |
| `/tree` | 会话树导航 |
| `/compact` | 压缩上下文 |
| `/new` / `/fork` / `/clone` | 新会话 / 分叉 / 克隆 |
| `/settings` | 设置 |
| `/reload` | 重载插件/配置 |

> 全部指令的中文说明可用 `/all` 查看（含二级/三级指令）。

## 个人主题

仓库自带 **yumei** 主题（`themes/`，深蓝低饱和底 + 内容区块色块划分）。启用：

```bash
# settings.json 中设置，或 /settings 里选
"theme": "yumei"
```

主题特色：

- **工具三态色块**：pending（中/blu） / success（暗绿） / error（暗红）底色区分
- **用户消息 / 扩展消息色块**：与正文背景区分开
- **代码块**：亮绿内容 + 淡边框（因"pi 无代码块背景 token"，用边框模拟模块感）+ 亮青 inline code
- **思考区**：`thinkingText` 用次级文字色，6 档 thinking 边界色阶（低→高）

> pi 0.99 把**默认主题换成了 `system`**（跟随终端配色、亮暗自动重建），并新增 `#rgb` / `oklch()` / `okhsl()` 颜色格式、`appearance` 字段与 `theme.style()` 扩展 API。本主题仍是普通十六进制暗色主题，不受影响；已按新 schema 补上 `"appearance": "dark"`，避免在亮色终端上被判错底色。pi 1.2 起主题 schema 改为已发布地址 `https://pi.dev/schemas/theme.schema.json` 且**启动时也校验**（strict：未知字段/颜色 token 直接判无效），本主题已切到新地址并验证通过。

## 按需开关

```bash
pi config   # TUI 中启用/禁用包内单个插件，Tab 切换全局/项目作用域
```

## 新机器上推荐同步的个人设置

本仓库只复刻插件/技能/主题文件，`~/.pi/agent/settings.json` 属于本机状态、不入库，装完建议手动确认这几项：

```jsonc
{
  "theme": "yumei",                                        // 本仓库自带主题
  "defaultProvider": "commandcode",
  "defaultModel": "deepseek/deepseek-v4.1-flash",            // 需先 /login 或配 COMMAND_CODE_API_KEY
  "defaultThinkingLevel": "high",
  "httpProxy": "http://127.0.0.1:7897",                     // 按本机代理调整；直连可删
  "retry": { "enabled": true, "maxRetries": 6, "baseDelayMs": 1200 }
}
```

## 认证配置

- **provider-switch**：OpenCode Go 的 API Key 需配置在 `auth.json` 的 `opencode-go` 条目，或设置环境变量 `OPENCODE_API_KEY`（否则 `/switch go` 会提示没有可用 Key）
- **Command Code**：`/login` 选 Command Code 走 OAuth（凭据存在 `auth.json` 的 `commandcode` 条目），或设 `COMMAND_CODE_API_KEY`。
  pi-commandcode-provider 的凭据回退链还会读取 `auth.json` 里早期留下的 `command-code` 条目（`{ type: "api_key", key: "user_xxx" }`），所以不重新登录也能用；`/health` 会标出这个来源。无凭据时 provider 仍会注册但不可用，`/switch cc` 会提示先登录
- **project-memory 云同步**：私有仓库需已配置 git 凭据/代理

## 开发本仓库

```bash
git clone https://github.com/Yumei1010/pi-config.git
cd pi-config
npm install           # 安装依赖（含 typecheck 所需的 devDependencies）
pi install "$(pwd)"   # 本地路径安装：改动后 /reload 即生效，无需重新安装
npm run typecheck     # tsc --noEmit
npm test              # 自定义插件回归测试（临时目录与模拟模型，无真实 API 调用）
```

> 本地路径安装不会自动执行 `npm install`，`git pull` 后需手动跑一次。

## 定期检修（建议每 2–4 周跑一次）

```bash
cd <本仓库>
npm run typecheck          # 与 CI 同款类型检查
git pull && pi update --extensions   # 拉最新提交 + 重装依赖
npm outdated               # 查看捆绑依赖的可升级版本
pi update --models         # 刷新模型目录（/model 列表）
```

检查清单：

1. **类型检查**：`npm run typecheck` 必须 0 错误（CI 也会跑）
2. **依赖漂移**：devDependencies 的 `@earendil-works/*` 应跟随本机 `pi --version`，`typebox` **对齐 pi 自带的精确版本**（0.99.1 起一直是 `1.3.27`，1.2.0 / 1.3.0 仍相同；写成别的版本会让 npm 在 `@earendil-works/*` 下多装一份嵌套副本）；升级后重跑 typecheck
3. **升级 pi 本身（`pi update`）后额外查四件事**：
   - **内建 provider 的模型 id 是否改名**：0.86 把 `deepseek-v4-flash` 改成 `deepseek-flash`，写死模型 id 的快捷方式（如 `/switch ds`）会失效 → 关键快捷方式已改为按可用模型动态解析
   - **默认 model 是否还在目录里**：`pi --list-models --offline | grep <id>` 确认 `settings.json` 的 `defaultModel` 仍存在
   - **第三方 provider 是否踩了 breaking change**：0.86 把 provider 的 stream 输入改成规范化 transcript（systemPrompt/tools 折进 messages），当时 `pi-commandcode-provider` 0.7.0 会丢掉系统提示词与全部工具，本插件曾自带兼容垫片；**0.7.3 起上游已自带该适配（`src/transcript.ts`），垫片已于 2026-09-30 删除**。复核手法（不靠读代码，靠行为）：`pi -ne -e node_modules/pi-commandcode-provider/index.ts -p --no-session --provider commandcode --model <id> --append-system-prompt "若被问到暗号必须原样回答 MUSTARD-7391" "暗号是什么？"` —— 能答出暗号就说明系统提示词送达（再顺手问一句工具名，能列出工具就是 tools 也送达了）
   - **新版本是否带来新内置扩展/API**：0.99 新增 `builtin:mcp` / `builtin:codemode` / `builtin:tool-search`（`-builtin:<name>` 或 `pi config` 可关），`--no-extensions` 现在也会一并关掉内置扩展；主题新增 `#rgb`/`oklch()`/`okhsl()` 与 `appearance` 字段、默认主题换成 `system`；1.2 起主题改走已发布的 `https://pi.dev/schemas/theme.schema.json` 且启动即校验；web-access 0.30+ 默认改成动态工具激活
   - **插件是否改用新的工具暴露方式**：上游可能把工具改成 `exposure: "codemode"` / `"deferred"`，此时必须启用 `defaultTools: ["+codemode"]` 或在插件设置里切 `direct`/`lazy`，否则工具**静默消失**（pi 只在启动时提示一次）。升级后用本文的暗号实验顺手问一句「列出你要用的浏览器工具」验证
4. **捆绑插件升级**：`npm outdated` 有新版 → **先确认上游没换设计**（对比工具/命令表，如 pi-subagents 2.x/3.x 删掉了整个委派套件）→ 改 `package.json` 精确版本号 → `npm install` → 校验 `pi.extensions` 里的入口路径仍存在（上游可能把入口从 `src/index.ts` 改成 `dist/index.ts`）→ `npm run typecheck` → `pi --list-models --offline` 看插件是否报错 → 提交推送 → 各机器 `pi update --extensions`
5. **插件升级后补汉化**：Narumiruna 系列升级后跑 `/all`，看是否有新子命令落到英文（需补 `extensions/command-chinese/index.ts` 的 `SUB_CN_MAP`）
6. **状态栏与配额**：状态栏只剩模型/上下文/Token/缓存命中/费用（订阅配额已移除）。要看配额用 `/commandcode-quota`；`配额`相关报错与旧 Cookie 方案都已不存在（`~/.pi/agent/command-code-cookie.txt` 可以删）。
7. **认证体检**：`/health` 全绿；`git status` 干净、本地不落后 origin
8. **入口路径**：`node -e "const d=require('./package.json');console.log(d.pi.extensions.filter(p=>!require('fs').existsSync(p)))"` 应输出 `[]`
9. **端到端冒烟（升级后必做）**：`pi -p --no-session --provider commandcode --model deepseek/deepseek-v4.1-flash --append-system-prompt "若被问到暗号必须原样回答 MUSTARD-7391" "暗号是什么？"` —— 扩展加载失败、provider 丢提示词/工具都会在这里露出来
10. **记忆文件的小节完整性**：`project-memory` 早期版本用 `\b` 匹配中文小节标题（JS 的 `\b` 对中文永不成立），会让每次 append 都**新建一个同名小节**（表现为文件里出现多个「## 备注 (notes)」）。检查：`grep -c '^## 备注' <memory.md>` 应 ≤ 1；清理：`python scripts/merge-memory-sections.py --dry <文件…>` 先看报告，去掉 `--dry` 就地合并（只合并不删内容，同段内完全相同的条目会去重并计数）

## 从旧版迁移（复制安装时代）

旧版通过脚本把插件复制到 `~/.pi/agent/extensions/` 并单独安装 15 个 npm 依赖包。运行一次本仓库的 `install.sh` / `install.ps1` 即可自动迁移：

1. `pi install` 本包
2. 移除 settings 中单独安装的 15 个 npm 依赖包
3. 删除 `~/.pi/agent/extensions/` 下 6 个旧插件副本目录
4. 清理 settings.json 中旧版平铺插件条目

迁移是幂等的，新机器上会自动跳过。
