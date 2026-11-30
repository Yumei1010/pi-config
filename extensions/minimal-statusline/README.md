# minimal-statusline

极简多彩状态栏——模型、上下文、Token、费用、缓存命中率一目了然。

## 显示项

| 状态 | 内容 |
|------|------|
| `s1` | 当前模型 |
| `s2` | 上下文使用率 / 模型上下文窗口 |
| `s3` | 累计输入 tokens |
| `s4` | 累计输出 tokens |
| `s5` | 缓存命中率（最新消息瞬时值） |
| `s6` | 会话费用（provider 真实计费，美元；0 时不显示） |

## 数据口径

与内置 footer 完全一致（对齐 `dist/modes/interactive/components/footer.js`）：

- 统计范围：`getEntries()` 里所有 assistant 消息、带 `usage` 的 toolResult 消息、`branch_summary` / `compaction` 条目
- 费用：provider 返回的真实 `usage.cost.total`（美元），不硬编码模型价格
- 缓存命中率：**最新一条** assistant 消息的 `cacheRead / (input + cacheRead + cacheWrite)`
- 格式化：≥10k 取整，<10k 保留一位小数

刷新时机：`session_start`、`agent_end`、`session_compact`、`session_tree` 全量重扫；`model_select` 立即刷新模型信息。最新 assistant 消息的提示 Token 为 0 时，缓存命中率显示 `--`，不会沿用上一条消息的比例。

## 为什么不显示订阅配额

2026-11 起把 `s7`（Command Code / OpenCode Go 的 5h·周·月百分比）整段移除了。原因：

- Command Code 的 alpha 配额端点（`/alpha/billing/credits`、`/alpha/usage/summary`）结构反复变动，Cookie 方案在 2026-10 彻底失效，改 Bearer key 之后仍时不时改字段，状态栏经常只能显示「配额 --」或「拉取失败」
- 状态栏每 30s 一次后台请求换来的信息，用 `/commandcode-quota` 一次看全（含套餐名、credits、5h/周窗口、API key 名）

要看配额就用：

```
/commandcode-quota      # Command Code 官方用量看板（provider 扩展自带）
/session                # 当前会话成本/Token 统计
```
