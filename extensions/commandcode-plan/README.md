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

1. **模型缓存** `~/.pi/agent/commandcode-models.json` 供 provider 冷启动注册。扩展将快照中可用的 ID 与模型目录取交集，模型、名称、上下文窗口或路由变化时更新缓存。
2. **`COMMANDCODE_MODELS_URL`** 在加载期间指向同一份结果的 `data:` URL。provider 读取后保留这个地址，后台刷新和 `/commandcode-refresh` 使用同一批模型。会话开始后扩展恢复环境变量，避免子进程继承临时目录。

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

快照由 `scripts/commandcode-plan-probe.mjs` 生成。脚本从公开目录获取模型 ID，最多并发 6 路，每个模型发一个 `max_tokens=16` 的推理请求。包括 `--dry` 在内的探测都会使用真实 API，可能消耗额度。结果包含套餐、地区限制和请求错误等分类。

目录请求不带 API Key。脚本忽略继承的 `data:` 目录，从真实目录探测。快照的来源地址只保存 origin 和路径。全量探测至少有一个模型成功时，才会用同目录临时文件替换快照。空目录、缺失或重复 ID、全部探测失败都会保留原文件。

凭据查找顺序为 `COMMAND_CODE_API_KEY` / `COMMANDCODE_API_KEY` → 当前 Pi 配置目录的 `auth.json` → `~/.commandcode/auth.json` → `~/.omp/agent/auth.json`。Pi 配置目录默认为 `~/.pi/agent`，可通过 `PI_CODING_AGENT_DIR` 切换。快照路径可由 `COMMANDCODE_AVAILABLE_CACHE` 单独指定。

## 用法

| 命令 / 操作 | 说明 |
|---|---|
| `node scripts/commandcode-plan-probe.mjs` | 探测并写快照（在仓库根目录跑） |
| `node scripts/commandcode-plan-probe.mjs --dry` | 只打印结果，不写快照 |
| `node scripts/commandcode-plan-probe.mjs --ids=a,b` | 只诊断指定模型，不替换全量快照。也支持 `--ids a,b` |
| `/commandcode-plan` | 查看本次是否过滤、快照时间与可用数 |
| `/commandcode-plan list` | 分列本次过滤结果、快照可用但目录缺失的模型，以及探测失败原因 |
| `/commandcode-plan refresh` | 就地重新探测，完成后 `/reload` 生效 |

改了快照要 `/reload` 或重开 pi——过滤发生在扩展工厂里，每次加载或重载时重新计算；能识别本扩展生成的 `data:` 地址，更新快照后重载即可重新过滤。

## 边界与注意

- **加载顺序依赖**：本仓库 `pi.extensions` 把 `extensions` 目录排在 node_modules 之前，本扩展的工厂一定跑在 pi-commandcode-provider 之前；如果你把 provider 入口挪到前面，过滤会失效。
- **自定义目录**：设置了非官方 `COMMANDCODE_MODELS_URL` 时交由 provider 自行处理。快照缺失或不合法时不进行套餐过滤。
- **离线与目录故障**：使用官方目录时，`pi --offline` 不发起目录网络请求。离线或在线目录获取失败时，使用磁盘上的 v2 模型缓存与快照取交集。缓存可能只包含上次过滤过的模型。没有交集时 `/commandcode-plan` 会显示未过滤的原因，离线模式保留 provider 原有缓存。恢复联网后运行 `/reload` 获取最新目录。
- **`/commandcode-status` 的 endpoint 行**会显示 `data:application/json;base64,…` 前缀。查看目录来源和过滤结果用 `/commandcode-plan`。
- **缓存会被重写**：本扩展写的就是 provider 自己的缓存文件（`COMMANDCODE_MODELS_CACHE` 可改路径）。删掉本扩展后，下次启动 provider 会自己 refresh 回全量。
- **快照会过期**：换套餐、CC 上新模型后都要重跑；超过 14 天 `/commandcode-plan` 会提醒。
