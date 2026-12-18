# provider-switch

在 DeepSeek 直连 / OpenCode Go 订阅 / Command Code 之间切换模型。

## 用法

| 命令 | 效果 |
|------|------|
| `/switch` | 按 Pi 当前可用目录列出三个 provider 的模型，包含过滤后的 Command Code |
| `/switch ds` | 切到 DeepSeek 直连（按可用模型动态选，优先 `deepseek-flash`） |
| `/switch go` / `opencode-go` / `opencode` | 切到 OpenCode Go，优先 `deepseek-v4-flash` |
| `/switch cc` | 切到 Command Code（`commandcode` provider，动态选默认模型，优先 Sonnet） |
| `/switch cco` / `cc-oauth` / `commandcode` | 同上（`cc` 的别名） |
| `/switch deepseek/deepseek-v4-pro` | 直接切到指定 provider/model |
| `/switch commandcode/deepseek/deepseek-v4.1-flash` | 模型 ID 中可含斜杠，只按第一个斜杠拆分 |
| `/health` | 检查各 provider 凭据 + models 端点连通性 |

## 支持的模型

- **DeepSeek 直连**：沿用 Pi 当前注册的模型
- **OpenCode Go**：DeepSeek V4 Flash/Pro、Kimi K2.7 Code/K2.6/K3、GLM 5.2/5.1、Grok 4.5、Hy3、MiMo V2.5/Pro、Qwen 3.7 Max/Plus/3.8 Max、MiniMax M3/2.7、GPT 5.6 Luna
- **TokenRhythm（基元律动）**：已于 2026-09-16 移除（免费额度用尽）；`/sync-models` 命令一并删除，如需恢复请查 git 历史
- **Command Code**：模型由捆绑的 `pi-commandcode-provider` 注册，受 [commandcode-plan](../commandcode-plan/README.md) 过滤。

每次打开菜单都会重新读取可用模型。快捷键找不到首选模型时，会选同一 provider 的首个可用模型。显式输入 `provider/model` 可访问其他已注册的 provider，模型不存在时会报错。

> 本插件曾自建 `command-code` provider（21 个手写模型）。它与 `commandcode` 上游相同、纯属重复，已于 2026-09-16 移除。

## 配置

需在 `~/.pi/agent/auth.json` 配置对应 provider 的 API Key（或设置环境变量兜底）：

- `deepseek`：DeepSeek 官方直连 Key
- `opencode-go`：OpenCode Go 订阅 Key（或 `OPENCODE_API_KEY`）
- `commandcode`：使用 `/login` 登录或设置 `COMMAND_CODE_API_KEY`。捆绑 provider 也兼容旧的 `command-code` 条目。

## 说明

- `/health` 使用 Pi 的凭据解析结果，显示来源类别，不直接读取 `auth.json`。环境变量、登录和凭据命令由 Pi 解析。
- 三个官方模型目录并发检查，每个请求最多等待 10 秒。Command Code 公开目录请求不带凭据。模型指向其他站点时，跳过对应官方目录检查。目录可达不代表具有推理权限。
- OpenCode Go 是 OpenAI/Anthropic 兼容 API，基础地址 `https://opencode.ai/zen/go/v1`
- 各模型按协议自动选择：DeepSeek/Kimi/GLM/Grok 走 `/chat/completions`，Qwen/MiniMax 走 `/messages`，GPT-5.6-Luna 走 `/responses`
- Command Code 的协议和路由由 `pi-commandcode-provider` 管理。
