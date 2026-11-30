# project-memory

两级记忆知识库（全局 + 项目）+ 条目级检索（RAG）+ GitHub 私有仓库云同步。

解决"上下文用满被迫新开会话，新会话要重新熟悉项目"的问题：目标/进度/决策/待办自动沉淀，每次提问按相关性检索注入，直接续上之前的工作。

## 两级记忆

| 层级 | 文件 | 内容 |
|------|------|------|
| 全局 | `~/.pi/agent/memory.md` | 跨项目：偏好、经验、编码习惯 |
| 项目 | `.pi/memory.md` | 目标(goal)/进度(progress)/已完成(completed)/决策(decisions)/待办(todos)/关键文件(files)/备注(notes) |

## 三重自动维护

1. **上下文 ≥80% 自动保存**：自动触发一轮 LLM 总结写入记忆（要求紧凑快照：progress 3–5 条、completed 只写里程碑、全文 ≤3500 字符），并提醒可安全新开会话（≥95% 红色警告）
2. **自动变更跟踪**：成功的 edit/write 修改记录到 `.pi/changes.json`，跳过项目外路径与 `.pi/` 配置自身的写入，新会话注入"最近修改的文件"
3. **模型自主维护**：完成里程碑时 `project_memory` 工具被自动调用（read/search/index/append/rewrite/clear，scope=global/project/all）

`/memory index force` 按每批 40 条顺序重建索引，每次调用内同一条目最多请求一次；模型返回的索引只应用到当前批次中的条目。

## 检索策略（RAG：条目级索引，v3 起取代分段预算）

记忆会持续变长（本仓库项目记忆已 20KB）。旧方案「按章节预算切行」的问题是：progress 一节长到 9KB 时，todos/decisions/notes 根本轮不到注入，且与当前提问是否相关无关。

现在改成**全检索、无固定章节**：

1. **切块**：每条 bullet / 独立段落 = 一个检索单元，带 `scope + section + 章内位置` 元数据。
2. **语义索引（写入时一次成本）**：用当前会话模型（`ctx.modelRegistry.complete`，即 `ctx.model`）给每条生成 **3–5 个中英混合关键词 + 一句 ≤20 字摘要**，缓存在 `memory.index.json`（项目在 `.pi/`，全局在 `~/.pi/agent/`）。缓存按条目 id（内容 hash）失效；新增条目先以纯文本参与检索，空闲（`session_start` / `agent_settled`）后台补索引，失败只降级、不影响写入。
3. **打分**：BM25（原文 ×3、关键词 ×2、摘要 ×2、章节名 ×1），两级记忆语料合并算 IDF（小语料不会被虚假抬高），叠加整段短语命中与新鲜度加权。
4. **注入**：`before_agent_start` 用 `event.prompt` 当 query 取 top-k，限总字符预算 2200 / 最多 14 条，作为一条 `customType: project-memory` 的**消息**注入——**不动 system prompt**，prompt 缓存前缀不被反复击穿；内容与上次相同时跳过注入。
5. **冷启动**：空提问或「继续/下一步/ok」这类泛提问、以及完全无命中时，退化为「每节最新 2 条」的概览，保证新会话仍有全局视野。
6. **兜底**：注入块尾部提示还有多少条未注入，让模型用 `operation=search query=<关键词>` 或 `operation=read section=<章节>` 自己捞。

## 命令

```
/memory                记忆概览（总大小 + 每节大小/条数 + 索引已语义化条数）
/memory global         全局记忆概览
/memory search <关键词>  按相关性检索条目（同一次检索也可让模型调 tool search）
/memory index          给尚未语义化的条目补关键词/摘要（`index force` 全量重建）
/memory <章节>          展开单节：goal|progress|completed|decisions|todos|files|notes
/memory save           让 AI 生成/更新记忆快照
/memory compact        让 AI 把记忆重写成紧凑快照（合重复、砍已完成）
/memory clear          清空项目记忆
/memory clear-global   清空全局记忆
```

## 云同步（一个私有仓库存所有项目记忆）

```
/memory cloud set <URL>   配置云端仓库（GitHub 私有仓库等）
/memory cloud push        本地记忆 → 云端（本机为准，先 pull 基线）
/memory cloud pull        云端 → 本地（换机恢复用）
/memory cloud status      查看同步状态
/memory cloud on | off    自动推送开关（记忆变化后 60s 节流同步）
```

**仓库布局**：`global.md` + `projects/<项目名>/memory.md`（项目域下可自由加子目录，如 `plan/`、`docs/`）。

**本地工作区**：`~/.pi/agent/memory-cloud/`（git clone，凭据/代理继承 git 配置）。

## 说明

- 每次提问自动注入：按 query 检索出的记忆条目（项目 + 全局混排）→ 最近修改文件；命中少时只有几百字符，命中多时封顶 2200 字符
- LLM 工具 `project_memory` 支持 `operation=read/search/index/append/rewrite/clear` 与 `scope=global/project/all`
  - `read` 不带 `section` 返回概览（各节大小/条数），带 `section` 返回单节全文
  - `search` 按关键词检索条目（关键词优于长句），返回带 `[项目/决策]` 这类来源标记的列表
  - `index` 重建/补齐语义索引，返回本次语义化条数与仍待处理条数
  - `append` 会跳过与节内已有条目重复的内容（模型反复 append 同一件事很常见），返回 `added/skipped`
- 云同步前会先 pull 基线，push 失败时提示手动在 `~/.pi/agent/memory-cloud` 推送
