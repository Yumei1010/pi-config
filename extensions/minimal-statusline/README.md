# minimal-statusline

极简多彩状态栏——模型、上下文、Token、费用、缓存命中率一目了然。

## 显示项

| 状态 | 内容 |
|------|------|
| `s1` | 当前模型 |
| `s2` | 上下文使用率 / 实际生效的上下文窗口 |
| `s3` | 累计输入 tokens |
| `s4` | 累计输出 tokens |
| `s5` | 最新一条助手回复的缓存命中率 |
| `s6` | 会话费用（美元，0 时不显示） |

## 数据口径

用量统计对齐 Pi 内置 footer 和 `/session`。

- 输入、输出和费用跨分支、跨压缩累计。除了助手回复、工具结果和摘要，还计入缓存预热、自动命名等独立 `usage` 记录。
- 费用取自 Pi 的 `usage.cost.total`，可能来自服务商账单，也可能由 Pi 按模型价格估算。
- 缓存命中率只用最新一条助手回复的 `cacheRead / (input + cacheRead + cacheWrite)`。分母为 0 时显示 `--`。
- 使用路由模型时，窗口取自 `getContextUsage()`。刚压缩后用量未知，仍显示已知窗口，例如 `?/128k`。

启动会话、结束一轮代理运行、切换模型、压缩、切换分支和更改标题时刷新。后台预热等独立用量会在下次刷新时计入。

## 为什么不显示订阅配额

2026-11 起把 `s7`（Command Code / OpenCode Go 的 5h·周·月百分比）整段移除了。原因：

- Command Code 的 alpha 配额端点（`/alpha/billing/credits`、`/alpha/usage/summary`）结构反复变动，Cookie 方案在 2026-10 彻底失效，改 Bearer key 之后仍时不时改字段，状态栏经常只能显示「配额 --」或「拉取失败」
- 状态栏每 30s 一次后台请求换来的信息，用 `/commandcode-quota` 一次看全（含套餐名、credits、5h/周窗口、API key 名）

要看配额就用：

```
/commandcode-quota      # Command Code 官方用量看板（provider 扩展自带）
/session                # 当前会话成本/Token 统计
```
