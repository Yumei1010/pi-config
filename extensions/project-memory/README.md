# project-memory

两级记忆知识库（全局 + 项目）+ GitHub 私有仓库云同步。

解决"上下文用满被迫新开会话，新会话要重新熟悉项目"的问题：目标/进度/决策/待办自动沉淀，新会话自动注入，直接续上之前的工作。

## 两级记忆

| 层级 | 文件 | 内容 |
|------|------|------|
| 全局 | `~/.pi/agent/memory.md` | 跨项目：偏好、经验、编码习惯 |
| 项目 | `.pi/memory.md` | 目标(goal)/进度(progress)/已完成(completed)/决策(decisions)/待办(todos)/关键文件(files)/备注(notes) |

## 三重自动维护

1. **上下文 ≥80% 自动保存**：自动触发一轮 LLM 总结写入记忆（要求紧凑快照：progress 3–5 条、completed 只写里程碑、全文 ≤3500 字符），并提醒可安全新开会话（≥95% 红色警告）
2. **自动变更跟踪**：edit/write 修改的文件记录到 `.pi/changes.json`，新会话注入"最近修改的文件"
3. **模型自主维护**：完成里程碑时 `project_memory` 工具被自动调用（read/append/rewrite/clear，scope=global/project）

## 注入策略（分段预算）

记忆文件会持续变长（本仓库的项目记忆已 20KB），旧版是「整文件头部截断 4000 字符」——progress 一节就能长到 9KB，结果 todos/files/decisions 永远进不了上下文。现在改成按章节分配预算：

| 章节 | 预算 | 说明 |
|---|---|---|
| goal | 400 | 目标通常 1–3 条，全给 |
| todos | 700 | 下一步要做的 |
| files | 500 | 关键文件与作用 |
| decisions | 800 | 技术选型 + 原因 |
| progress | 800 | 只取最新的几条（append 把新条目插在节首） |
| notes | 400 | 经验/坑 |
| completed | 240 | 只给最新里程碑一行 |
| 自定义章节 | 300/节 | 用户自建的章节不会被丢 |

- 项目记忆总预算 3200 字符，全局记忆 900 字符；被裁的章节结尾会写「还有 N 行未注入，用 project_memory operation=read section=<章节> 展开」
- 预算耗尽的章节不再硬抹，而是列在注入块末尾的「未注入：…」里
- 文件超过 12KB 时注入尾部会提醒 `/memory compact`

## 命令

```
/memory                记忆概览（总大小 + 每节大小/条数）
/memory global         全局记忆概览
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

- 每次请求自动注入：全局记忆 → 项目记忆（分段预算）→ 最近修改文件
- LLM 工具 `project_memory` 支持 `operation=read/append/rewrite/clear` 与 `scope=global/project`
  - `read` 带 `section` 只返回单节（大记忆不要整体读，20KB 会直接吃掉上下文）
  - `append` 会跳过与节内已有条目重复的内容（模型反复 append 同一件事很常见），返回 `added/skipped`
- 云同步前会先 pull 基线，push 失败时提示手动在 `~/.pi/agent/memory-cloud` 推送
