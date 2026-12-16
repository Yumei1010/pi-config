# commandcode-plan

让 Command Code 的模型列表**只显示当前套餐真正可用的模型**。

## 问题

`GET /provider/v1/models` 返回的是全量目录（2026-12-16 为 115 个），与你的套餐无关。套餐外的模型只在真正推理时回：

```json
{"message":"MODEL_NOT_IN_PLAN: GPT-5.4 available in Pro and above plans or extra on demand usage",
 "type":"permission_error","code":"FORBIDDEN"}
```

pi 的模型选择器没有「隐藏模型」能力：`models.json` 只能覆盖（`modelOverrides`）、不能删除，`enabledModels` 只影响 Ctrl+P 循环。于是选择器里常年躺着一半点不动的模型。

## 做法

pi-commandcode-provider 的两个数据源都被接管（**在它注册 provider 之前**）：

1. **模型缓存** `~/.pi/agent/commandcode-models.json`：provider 冷启动先读缓存注册模型（然后才后台 refresh），所以这里注入过滤后的列表，首屏就是干净的
2. **`COMMANDCODE_MODELS_URL`**：指向过滤后目录的 `data:` URL，让后台 refresh / `/commandcode-refresh` 拿到同一批模型，不会又变回全量

过滤依据是可用性快照 `~/.pi/agent/commandcode-available.json`：

```json
{
  "version": 1,
  "checkedAt": "2026-12-16T06:32:11.941Z",
  "source": "https://api.commandcode.ai/provider/v1/models",
  "totals": { "catalog": 115, "available": 72 },
  "models": [{ "id": "deepseek/deepseek-v4.1-flash", "ok": true, "status": 200, "code": "ok" }]
}
```

快照由 `scripts/commandcode-plan-probe.mjs` 生成：对每个模型发一个 `max_tokens=16` 的最小请求，按返回码分类（`ok` / `not_in_plan(Pro and above)` / `upstream_refused` / `region_unavailable` / `not_found` / `bad_request`）。403 不计费，通过的请求成本可忽略；6 路并发，全量约 30–60 秒。

> 在 pi 会话的 bash 里跑时，环境里已有本扩展注入的 `COMMANDCODE_MODELS_URL`（过滤后的 `data:` URL）；脚本会忽略它并改对真实 API 探测，否则只能看到上一份快照里的模型。

key 查找顺序：`COMMAND_CODE_API_KEY` / `COMMANDCODE_API_KEY` → `~/.pi/agent/auth.json` → `~/.commandcode/auth.json` → `~/.omp/agent/auth.json`。**pi 的凭据库排在最前**——`~/.commandcode/auth.json` 里经常留着官方 CLI 的旧 key，先读它会让探测全 401。

## 用法

| 命令 / 操作 | 说明 |
|---|---|
| `node scripts/commandcode-plan-probe.mjs` | 探测并写快照（在仓库根目录跑） |
| `node scripts/commandcode-plan-probe.mjs --dry` | 只打印结果，不写快照 |
| `node scripts/commandcode-plan-probe.mjs --ids=a,b` | 只探测指定模型 |
| `/commandcode-plan` | 查看本次是否过滤、快照时间与可用数 |
| `/commandcode-plan list` | 列出可用 / 不可用模型及原因 |
| `/commandcode-plan refresh` | 就地重新探测，完成后 `/reload` 生效 |

改了快照要 `/reload` 或重开 pi——过滤发生在扩展工厂里，每次加载或重载时重新计算；能识别本扩展生成的 `data:` 地址，更新快照后重载即可重新过滤。

## 边界与注意

- **加载顺序依赖**：本仓库 `pi.extensions` 把 `extensions` 目录排在 node_modules 之前，本扩展的工厂一定跑在 pi-commandcode-provider 之前；如果你把 provider 入口挪到前面，过滤会失效。
- **不接管的情况**：快照缺失/不合法、或你自己设了 `COMMANDCODE_MODELS_URL`（镜像/代理）时，本扩展什么都不做，直接显示全部模型。
- **`/commandcode-status` 的 endpoint 行**会显示 `data:application/json;base64,…` 前缀（provider 的红版权只保留 host/path），属预期现象。
- **缓存会被重写**：本扩展写的就是 provider 自己的缓存文件（`COMMANDCODE_MODELS_CACHE` 可改路径）。删掉本扩展后，下次启动 provider 会自己 refresh 回全量。
- **快照会过期**：换套餐、CC 上新模型后都要重跑；超过 14 天 `/commandcode-plan` 会提醒。
