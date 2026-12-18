# project-memory

两级项目记忆：默认由当前聊天模型的独立后台子任务整理语义切片、关键词和摘要，SQLite 保存切片，BM25 负责本地检索，**不需要 embedding 服务**。Markdown 为可编辑来源；向量混合检索保留为可选后端。无需启动数据库服务，无新增 npm 依赖；使用 Node 内置 `node:sqlite`（Node ≥22.19，部分 Node 版本会输出实验性 API 提示）。

## 默认行为与升级

- 项目记忆仍在 `.pi/memory.md`，全局记忆仍在 Pi agent 目录的 `memory.md`；已有 Markdown 无需转换。
- 默认使用 **模型协作切片 + BM25**，不需要额外模型地址、API Key 或 embedding 维度。
- `memory.index.json` v3/v4 可读，后台维护后写成 v5：新增语义切片方案。旧关键词/摘要继续可检索，基础条目逐步交给子任务整理；Markdown 不因升级而重写。
- 有记忆时，在原文件同目录生成 `memory.sqlite`，保存切片、章节、父条目、原文行号和向量。数据库是可删除重建的本地缓存。
- 切片 ID 改用 SHA-256，来源按规范化绝对路径区分；同名项目不会共享向量库。编辑正文会生成新的切片 ID，当前不维护跨改写的逻辑条目版本历史。

## 默认的模型协作模式

主对话继续工作，后台子任务复用 `ctx.model` 和 Pi 的认证配置，用独立的模型请求上下文整理记忆。子任务只看到本批记忆原文和固定的整理指令，不带主对话历史、不注册工具、不读写文件。它是轻量的模型子任务，不启动 `pi-subagents` 工作流或额外 Pi 进程。

1. 程序先用 Markdown 结构生成可立即检索的基础条目，给每个条目的原文行编号。
2. 子任务提出连续的 `start/end` 行范围，为各片生成关键词、同义词、常见问法和摘要。
3. 程序检查范围是否覆盖全文、是否连续、不重叠、不越界、不拆代码块。检索正文始终从原文截取，模型生成的改写不会代替事实。
4. 合法切片写入索引和 SQLite，并保留原文路径、行号与父条目；无效切片方案退回完整原文。模型只生成派生索引，不修改 Markdown。
5. 查询时用原文、关键词、摘要进行 BM25 检索，默认模式不会在每次查询时再调用模型。

默认无配置即可工作。如果之前启用了向量后端，在 Pi agent 目录的 `memory-rag.json`（默认 `~/.pi/agent/memory-rag.json`，跟随 `PI_CODING_AGENT_DIR`）改为：

```json
{
  "mode": "agent"
}
```

参见 [默认配置示例](memory-rag.example.json)。本项目目录中的配置不会被自动读取。

```text
/memory rag            查看当前模式、切片数及已由子任务整理的条目数
/memory rag index      增量整理（每个 scope 最多 3 批，每批至多 16 个基础条目）
/memory rag rebuild    删除两级 SQLite 缓存并全量重新整理、入库
/memory index force    强制重新整理全部基础条目
```

`session_start` / `agent_settled`、追加与重写后，会后台补一批索引；同一来源的后台与手动请求会合并，避免重复调用。每批原文约 24000 字符预算，单条送入子任务最多 12000 字符；更长内容保持完整原文，只从可见前缀提炼条目级关键词，不按截断内容切片。若模型明确因输出长度截断，则缩小批次减半重试；单条仍超限时保留基础切片并报告。整批 JSON 有错误时，只接受能独立解析、且通过来源检查的完整记录，不猜测修复内容；失败条目最多尝试两次，之后保留待处理状态。每次模型请求最多等待 90 秒，切换或关闭会话会取消后台请求。

整理过程会消耗当前模型的额度；未变条目复用结果。请求失败或当前没有模型时，基础条目依然可检索，之后可重试。模型自行提炼关键词的方案不是向量检索，语义改写的召回依赖生成的关键词和摘要质量。

## 可选：向量后端

只有需要时才配置，示例见 [向量配置](memory-rag.vector.example.json)：`mode=vector`、`enabled=true`，再填完整 `endpoint`、实际 `model`、输出 `dimensions`。现有未写 `mode` 的已启用向量配置也保持兼容。

服务需兼容 OpenAI embeddings 的 `model/input/dimensions/encoding_format` 请求字段与 `data[{index,embedding}]` 响应格式。需要认证时增加 `apiKeyEnv`，指向启动 Pi 环境中的凭据变量；凭据不写入索引。该模式会把记忆切片和查询发送到配置的 endpoint，不运行默认的切片整理子任务。

该后端用精确余弦扫描与 BM25 双路召回，再以 RRF 融合；`minSimilarity` 默认 0.5，查询超时默认 1500ms，失败后 30 秒内退回 BM25。更换 endpoint、模型、维度或 revision 不会混用旧向量。增量索引每个 scope 最多 3 批、每批 32 条，后台每批超时 20 秒。尚未引入 ANN 索引或重排模型。

修改配置后下一次操作即可读取，无需重载；升级插件代码需 `/reload`。

## 切片、入库和检索

基础切片由 Markdown 根条目、续行、嵌套列表、段落和代码块生成，目标上限约 1200 字符。默认子任务在基础条目内部提出更细的语义分组，不能跨项目合并条目；单个超长行或代码块保持完整，自动注入放不下时可 `read section=…` 查阅。

SQLite 同步当前切片快照。新增、重写、清空会更新切片，删除切片会级联删除其可选向量。外部编辑在下次读取时同步；异步整理响应会按最新原文校验，只应用到仍存在的基础条目。切片方案按正文哈希复用，改动正文后重新整理；无需每次查询重新调用模型。

BM25 对原文、子任务生成的关键词、摘要和章节打分，保留中文 bigram。自动注入最多 14 条、同一父条目最多两片，含来源的检索块不超过 2200 字符。结果附带原文件、行号及短 ID。明确问题无可靠命中时允许不注入；“继续/下一步”等泛提问补各节最新条目。

`index.ts` 的工具、命令和自动注入共用同一套检索模块。派生索引失败不回滚已经保存的 Markdown；可用 `/memory rag` 查看状态，SQLite 缓存损坏时用 `/memory rag rebuild` 重建。独立模型整理仍可能生成不准确的摘要或漏掉关键词，因此命中结果始终返回原文以便核实。

## 常用操作

| 命令 | 功能 |
|---|---|
| `/memory` / `/memory global` | 项目/全局记忆概览 |
| `/memory search <问题或关键词>` | 主动检索记忆，返回来源 |
| `/memory index` | 当前模式的增量索引：默认由后台子任务切片并提炼关键词/摘要 |
| `/memory index force` | 全量重建当前模式索引 |
| `/memory goal` 等章节名 | 读取单节全文 |
| `/memory save` / `/memory compact` | 请求模型保存或压缩记忆快照 |
| `/memory clear` / `/memory clear-global` | 确认后清空对应 Markdown 和切片缓存 |

模型工具 `project_memory` 保留 `read/search/index/append/rewrite/clear`，支持 `scope=project/global/all`（all 用于 search/index）。`search` 可使用自然语言；`read section=…` 读取完整章节。`append` 对完全重复的条目去重。

上下文达到 80% 时触发紧凑快照保存，95% 时提示临界；成功的 edit/write 自动跟踪到 `.pi/changes.json`，跳过项目外路径与 `.pi/` 配置。

## 云同步

```text
/memory cloud set <URL>   配置私有 Git 仓库
/memory cloud push        本地 Markdown 覆盖云端对应文件并推送
/memory cloud pull        云端 Markdown 覆盖本地对应文件
/memory cloud status      查看状态
/memory cloud on | off    开关自动推送（60 秒节流）
```

云端仍按目录名映射项目，同名项目共用同一路径。两台机器上如有同名的不同项目，请先改名再同步。

- 推送只提交非空的 `global.md` 和 `projects/<目录名>/memory.md`。导出前逐级检查所有目标路径，遇到符号链接、Windows 目录联接或多重硬链接文件时停止写入。其他暂存文件、未跟踪文件和 SQLite 缓存保持原状。上一次提交后推送失败，修复网络或凭据后重新执行 `/memory cloud push` 即可重试。
- 拉取从远端提交读取 Markdown 并更新本地切片缓存。远端缺失或为空的文件不会清空本地记忆。工作区有未推送提交时会停止拉取，避免覆盖待同步内容。
- 同步前检查 `origin` 唯一的拉取与推送地址是否均与配置一致。`/memory cloud status` 显示同步工作区当前分支及其本地、远端同名分支的提交。更换仓库时，先检查并备份 Pi agent 目录下的 `memory-cloud` 工作区，将旧工作区移走后再同步。插件会重新克隆目标仓库。
- 远端不可访问、分支分叉或存在涉及其他文件的未推送提交时，先在 `memory-cloud` 工作区检查 Git 状态并处理，再重试同步。

## 代码结构与验证

`index.ts` 负责 Pi 工具、命令和事件；`lib/` 分离 document/chunker、files、indexing/store、lexical/retrieval、embedding/vector-indexer、enrichment/maintenance、sync。

```bash
npm run typecheck
npm test
```

测试使用临时目录、模拟后台子任务、确定性向量和本地 HTTP 服务，覆盖模型切片边界校验、增量整理、删除与异步竞态、同名项目隔离、模型版本切换、语义改写召回、错误回退、旧索引迁移及原文溯源。真实 embedding 模型的召回质量仍需用你的实际记忆问题评估。

真实模型测试可用 `scripts/eval-project-memory.mjs`：先在本地准备私有 cases JSON（`projects` 数组，每项包含 `name`、`source` 和 `queries`；问题含 `id/kind/query`，正例增加匹配原文的正则 `expected`），再显式加 `--live` 运行。它复制记忆到临时目录，通过本机配置的默认模型（加载 Command Code provider）整理，记录固定题目上的 top-5 命中、实际注入、原文完整性、切片数、Token 用量和耗时。它会产生真实模型调用；私有题目与报告应放在已忽略的 `.pi/evaluations/`，不提交到 Git。

```bash
node scripts/eval-project-memory.mjs --live --cases .pi/evaluations/cases.json --output .pi/evaluations/report.json
```

可用 `--reuse-index <上次报告.json>` 复用同一题目集、同一原文哈希下的缓存，只补待处理条目。当前语义范围以行号为边界，单行包含多个事实时不会进一步拆句；“关键词召回变好”与“模型切片变好”需分别评估。
