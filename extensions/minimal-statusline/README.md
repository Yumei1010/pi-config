# minimal-statusline

极简多彩状态栏——模型、上下文、Token、费用、缓存命中率、订阅配额一目了然。

## 显示项

| 状态 | 内容 |
|------|------|
| `s1` | 当前模型 |
| `s2` | 上下文使用率 / 模型上下文窗口 |
| `s3` | 累计输入 tokens |
| `s4` | 累计输出 tokens |
| `s5` | 缓存命中率（最新消息瞬时值） |
| `s6` | 会话费用（provider 真实计费，美元） |
| `s7` | **订阅配额**（仅订阅制 provider 显示）：5h / 周 / 月 百分比 |

## 订阅配额（s7）

当当前模型属于**订阅制 provider** 时显示配额使用百分比：

- **Command Code**（provider id `commandcode`，兼容 `command-code`）
  - 数据源：Provider API 的 alpha 端点，`Authorization: Bearer <API key>`
    - `GET /alpha/whoami` → 组织账号取 `org.id`（个人账号 `org` 为 `null`，省略 `orgId` 参数）
    - `GET /alpha/billing/credits[?orgId=]` → `windowLimits.fiveHour` / `windowLimits.weekly` 的 `used`/`cap`，以及 `credits.monthlyCredits`（本月剩余）
    - `GET /alpha/usage/summary[?orgId=]` → 本计费周期 `totalCost`（本月已用）
  - `5h` / `周` = used ÷ cap
  - `月` = 本周期已用 ÷（已用 + 剩余）：**不写死套餐价目表**，所以 GO（$10）、GOAT（$70）到 Ultra（$300）都算得对，中途加购 credits 也不会算错
- **OpenCode Go**（`opencode-go`）：从官方 `GET https://opencode.ai/zen/go/v1/usage` 拉取
  - `5h` = 5小时滚动窗口用量
  - `周` = 每周窗口用量
  - `月` = 每月窗口用量

数据缓存在内存 30s（每个 provider 独立 TTL，切换 provider 不会读到另一家的值），每次 `agent_end` 后强制刷新。

色阶：>90% 红 / >75% 橙 / >50% 灰 / >20% 绿 / 其余暗。

### 状态含义

| s7 文案 | 含义 | 处理 |
|---------|------|------|
| `5h 26% 周 78% 月 66%` | 正常 | — |
| `配额 未登录` | 找不到 Command Code 的 API key | 检查下面的凭据来源，或 `pi /login` 选 Command Code |
| `配额 拉取失败` | 有 key，但请求失败 / key 失效 / 上游返回结构变了 | `/commandcode-quota` 看详细报错；401/403 需重新登录 |
| `配额 --` | 端点是通的，但账号没有任何窗口数据（例如纯按量付费） | — |

## 配置

- **Command Code**：API key 查找顺序与 `pi-commandcode-provider` 一致
  1. `COMMAND_CODE_API_KEY` / `COMMANDCODE_API_KEY` 环境变量
  2. `~/.commandcode/auth.json`（官方 CLI）
  3. `~/.pi/agent/auth.json`
  4. `~/.omp/agent/auth.json`

  条目名 `commandcode` 或 `command-code` 都认，shape 支持 `{"type":"api","key":…}`、`{"type":"oauth","access":…}`、裸字符串。

  > 旧版（≤2026-10）走 `api.commandcode.ai/internal/billing/*` + 浏览器 Cookie（`~/.pi/agent/command-code-cookie.txt`）。该端点现在一律返回 401 `UNAUTHORIZED`，Cookie 过期/失效后表现为状态栏永远显示「配额 --」。如果本机还留着这个文件，可以删掉。
- **OpenCode Go**：auth.json 的 `opencode-go` 条目（API key）——已配置则自动生效
