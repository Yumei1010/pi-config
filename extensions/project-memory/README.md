# project-memory

项目状态写入项目目录的 `.pi/memory.md`，跨项目偏好写入 Pi agent 目录的 `memory.md`。后者默认位于 `~/.pi/agent`，可用 `PI_CODING_AGENT_DIR` 更改。Markdown 可直接编辑，旧文件无需转换，安装新代码后在 Pi 中运行 `/reload`。

## 常用操作

| 命令 | 用途 |
| --- | --- |
| `/memory`、`/memory global` | 查看项目或全局记忆的章节和索引概况 |
| `/memory notes`、`/memory global notes` | 展开指定章节，界面最多显示 2500 字符。工具 `read section=notes` 可返回全文 |
| `/memory search 索引` | 检索项目、全局和当前项目订阅的共享库 |
| `/memory search --page 2 索引`、`/memory global search 索引` | 每页 5 条，支持只检索全局 |
| `/memory explain 索引` | 预览本轮会注入什么，显示命中字段、匹配词、分数和跳过原因 |
| `/memory entries [页码]` | 查看逻辑 ID、状态、来源和核实时间，每页 12 条 |
| `/memory save`、`/memory compact` | 请求主模型保存或压缩项目快照。命令发出后由模型执行读写 |
| `/memory doctor` | 本机只读检查重复章节和条目、元数据、历史、写锁、索引、SQLite、共享库和云端配置，无网络请求 |
| `/memory stats` | 查看本会话自动和手动命中、重复跳过、注入量、整理子任务报告的用量与费用 |

模型可以使用 `project_memory` 的 `read / search / index / append / rewrite / clear`。读写默认针对项目，`scope=global` 针对全局。`scope=all` 只适用于 search 和 index。未指定范围的 search 与 all 一样，会检索已订阅的共享库。index 只操作项目和全局。

`append` 在指定章节开头添加要点，默认章节为 notes，跳过已有和同批重复行。`read` 返回当前版本号 `revision`。整体改写前先读取当前快照和相关章节，把版本号传给 `rewrite`。省略版本号时，插件会使用本会话上次读到或成功改写的版本。此前没有读取过的旧调用仍可写入。若版本已变化，重新读取并合并变更。

## 条目和版本

条目 ID 和历史版本号均可用唯一前缀，至少 6 位。以下操作默认针对项目，插入 `global` 可操作全局，例如 `/memory global history`。

| 命令 | 作用 |
| --- | --- |
| `/memory pin <ID>`、`unpin <ID>` | 固定或取消固定。固定的有效条目在相关候选中优先，模型整体改写必须保留原文和章节 |
| `/memory edit <ID> <新内容>` | 修改单行条目，保留逻辑 ID，清除旧核实时间 |
| `/memory verify <ID>` | 记录人工核实时间。doctor 会列出有时间记录且超过 90 天未更新或核实的有效条目数量 |
| `/memory done <ID>`、`archive <ID>` | 标记完成或归档，取消固定，保留原文 |
| `/memory supersede <旧ID> <新ID>` | 新条目继承固定状态，旧条目标记已替代 |
| `/memory activate <ID>` | 恢复条目为有效状态 |
| `/memory history`、`diff [版本]` | 查看最近 20 个不同的本地历史版本，比较指定版本与当前记忆。默认比较上一版 |
| `/memory restore <版本>` | 预览差异并确认。恢复前再次检查当前版本，原版本也进入历史 |
| `/memory clear`、`/memory clear-global` | 交互确认后清空所选 Markdown，删除条目元数据、本地历史、索引及向量缓存。清空项目也删除近期文件记录 |

清空不可通过插件历史撤销。它保留 Pi 会话记录、其他范围的记忆和云端 Git 历史。非交互环境不能确认清空、恢复或选择冲突版本。

条目最初以章节和原文的内容摘要标识。模型写入及手动标记的状态存放在同目录的 `memory.entries.json`。通过 edit 调整内容时，逻辑 ID 不变，内容摘要随之更新。直接在编辑器中改写正文、移动章节或让模型整篇改写会把改动过的文字识别为新条目。需要保留身份时使用 edit。多行段落和代码块保留 Markdown 结构。

插件写入时按文件排队，同目录的 `.lock` 协调多个 Pi 进程。文件先写同目录临时文件，再同步并替换。普通改写、条目标记和云端拉取把旧正文与元数据存入 `memory.history.json`。外部编辑器的修改不经过插件历史。历史和索引可能含原文，项目应忽略 `.pi/`。

## 检索和注入

手动搜索会标出已完成、已归档和已替代的条目。命中会显示原文片段、路径、行号和短 ID。长行围绕匹配位置截取。命令和工具共用分页规则，工具用 `page=2` 翻页。手动搜索不受自动注入预算限制，也不会为“继续”这类泛提问补项目概览。

自动注入使用以下规则。

- 只选有效条目。模型写入 completed 章节的新条目自动标记为已完成。插件按 Pi 当前会话中模型实际可见的消息核对内容指纹，重载后仍能去重。压缩、分支切换或上下文编辑移除了先前注入的内容时，条目可以重新入选。
- 某个来源的条目状态损坏时，跳过该来源并提示检查。其余来源继续参与检索。
- 较长问题仅匹配某个代码标识符中的一个拆词时，手动搜索仍可查到。没有完整标识符或向量等额外证据时，自动注入会跳过该条目。
- 较长问题只在生成的关键词中匹配一个中文双字词时，默认跳过。精确短语和有向量佐证的候选仍可入选。独立搜索“不能”等常用问句用词仍可查到原文。
- “继续”“下一步”等泛提问可补充项目和全局概览。具体问题无匹配时允许空结果。
- 总计最多 14 个切片，同一父条目最多 2 片。整个注入块含来源、近期文件和提示，最多 2200 字符，且按 UTF-8 字节数除以 3 向上取整估算不超过 1100 tokens。单条长文本可截取预览。模型实际分词会有差异。
- 跟踪成功的 edit 和 write，最近 20 个路径写入 `.pi/changes.json`。只附上 7 天内与问题相关的至多 3 个路径，泛提问可附近期文件。项目外和 Pi 配置路径会被过滤。
- 上下文达到 80% 后请求一次紧凑保存，达到 95% 时另发临界提醒。一次压缩周期内不会重复请求保存。

`explain` 使用同一次排序和筛选逻辑，展示前 8 个候选的入选或跳过原因。预览不消耗去重名额。统计只在内存中累计，不另存查询和正文。手动命中统计搜索请求次数，自动命中统计找到有效候选的问题次数，包含因已注入而跳过的问题。

## 共享知识库

同一台机器上的多个项目可显式共享一组约定。订阅配置位于 agent 目录的 `memory-libraries.json`，按项目完整路径的摘要区分同名项目。项目目录中的配置无法自行添加订阅。

```text
/memory library subscribe godot-csharp
/memory library append godot-csharp 修改节点后需要验证场景的保存和重新加载。
/memory library list
/memory library manage godot-csharp entries
/memory library manage godot-csharp edit <ID> <新内容>
/memory library manage godot-csharp history
/memory library unsubscribe godot-csharp
```

库名使用 1–64 位英文字母、数字、下划线或连字符，首位使用字母或数字。名称统一转为小写，拒绝设备名和链接路径。库文件位于 agent 目录的 `memory-libraries/<库名>/memory.md`。manage 可复用条目和历史命令，禁止整库清空。取消订阅只影响当前项目。

共享库仅做本机文本检索，不会自动整理、建向量或随云同步上传。用户需要显式追加共享内容。相关原文可进入订阅项目的模型上下文，泛提问不会注入共享库概览。指定 `scope=project` 或 `global` 的搜索不会读取共享库。

## 索引和数据流

Markdown 的根列表项、续行、嵌套列表、段落和代码块生成基础切片，目标上限约 1200 字符，单行和代码块保持完整。BM25 在各来源的同一语料中计算，原文权重 3，关键词和摘要各 2，章节标题 1。中文使用双字组合，代码路径和驼峰标识符先整体打分，再拆词补充候选。单独查询错误码、代码路径和驼峰标识符时要求完整名称匹配，跳过向量请求。查询默认不调用模型。

内存仅复用最近一组语料的倒排索引，按原文、章节、关键词和摘要校验。大于约 25 万字符的语料不保留该缓存。每次检索从当前文件取正文位置和条目状态，清空记忆或退出会话时释放缓存。

默认使用[模型协作模式](memory-rag.example.json)。后台整理复用当前会话的模型与认证，通过独立请求发送本批项目或全局记忆原文，不传主对话历史，不注册工具。模型建议切片行号、关键词、同义词和摘要。主程序验证行号连续、无重叠、完整覆盖、没有切断代码块。命中正文始终取自原文。整理消耗模型额度，已报告的用量通过 `pi.appendUsage` 记入会话。失败、取消或模型不可用时保留基础文本检索。

| 命令 | 用途 |
| --- | --- |
| `/memory rag` | 查看模式、切片数量和索引覆盖 |
| `/memory index` | 增量整理。每个范围至多 3 批，每批最多 16 个基础条目，向量模式每批最多 32 条 |
| `/memory rag index` | 本地模式补完当前待处理切片。其他模式和 `/memory index` 相同 |
| `/memory index force` | 重新整理所有基础条目 |
| `/memory rag rebuild` | 删除项目和全局 SQLite 缓存并重新整理 |

后台维护在原文旁生成 `memory.index.json` 和 `memory.sqlite` 等本机缓存。关键词索引兼容 v3/v4，更新后保存 v5 语义切片方案。SQLite 保存切片和可选向量。使用 Node 自带的 `node:sqlite`，要求 Node ≥22.19，部分版本会显示实验性提示。

### 可选的本地中英检索

适合用英文提问、中文记录或经常改换说法的项目。默认安装不需要 Python，也不下载权重。启用后，向量处理由本机 CPU 完成，停用模型整理子任务，已有的切片、关键词和摘要仍可用。命中的原文会按注入规则进入当前聊天模型的上下文。云同步仍由单独的配置控制。

在仓库根目录执行以下命令。建议使用独立的 Python 虚拟环境，安装和运行时使用同一个解释器。

```bash
python -m pip install numpy onnxruntime tokenizers
npm run setup:memory-local
npm run setup:memory-local -- --verify
```

安装器从 Hugging Face 下载 [Jina 中英模型](https://huggingface.co/jinaai/jina-embeddings-v2-base-zh) 的量化 ONNX 文件和分词器，合计约 164 MB。版本、大小和 SHA-256 固定在[清单](local-model.json)。文件通过校验后才替换目标文件，默认目录是 `~/.cache/pi-project-memory/<revision>`。`--verify` 只在本地校验并试算。系统只提供 `python3` 时可用 `python3 -I -B scripts/setup-memory-local.py`，选项相同。

1. 按[本地模式示例](memory-rag.local.example.json)设置 Pi agent 目录中的 `memory-rag.json`。需要指定解释器时，把安装器最后显示的绝对路径填入 `pythonPath`。指定缓存位置时，在安装命令末尾加 `-- --model-dir <目录>`，并把该目录的绝对路径填入 `modelDir`。
2. 在 Pi 执行 `/reload`、`/memory rag index`，用 `/memory rag` 查看当前模型的向量覆盖。切换模式仅接受 agent 级配置，项目中的同名文件不生效。
3. 用 `/memory explain <问题>` 检查余弦分数、文本命中、过滤原因或回退状态。切回默认模型整理可写入 `{"mode":"agent"}`。

本地进程通过管道接收文本，启动时重新校验实际加载的文件，不执行模型仓库中的代码。每次最多传 8 条，单条截取前 6000 个字符并最多编码 512 个模型 token。逐条独立编码，取平均并归一化为 768 维向量。索引按原文内容和模型版本复用。查询默认超时 3500 毫秒，失败后 30 秒内回退到 BM25。进程空闲 60 秒、会话关闭或清空记忆时释放。

本地检索将最多 5 个余弦分数达到 `minSimilarity`（默认 0.35）的候选与 BM25 融合。精确短语或多词明显领先的文本命中优先。仅靠向量的候选要进入自动注入，最强有效候选须达到 0.40，且该条与最高分相差不超过 0.05。较长问题仅匹配一个中文双字词，且本地余弦低于 0.30、未达到检索阈值时，仅保留给手动搜索。语义相关仍可能答非所问，可核对行号和原文。

### 可选的外部向量服务

仅从 agent 目录读取 `memory-rag.json`。按[向量配置示例](memory-rag.vector.example.json)填写 `mode=vector`、`enabled=true`、完整 endpoint、model 和 dimensions。需要凭据时用 apiKeyEnv 指定环境变量。旧版只有 enabled 的配置仍可用。切回默认模式可填 `{"mode":"agent"}`。配置在下一次操作时生效。

服务需兼容 OpenAI embeddings 的 model、input、dimensions、encoding_format 请求字段和带 index、embedding 的 data 数组响应。该模式会向配置的服务发送项目和全局记忆切片及检索问题，停用模型整理子任务。外部向量服务的费用未计入整理子任务统计。

向量后端使用精确余弦扫描，结合 BM25 和倒数排名融合（RRF）。minSimilarity 默认 0.5，查询默认超时 1500 毫秒，失败后 30 秒内回退到文本检索。更换 endpoint、model、dimensions 或 revision 后不会复用旧向量。向量请求结束后重新读取当前原文，防止清空或改写后返回旧内容。

## Git 云同步

```text
/memory cloud set <私有仓库 URL 或本地绝对路径>
/memory cloud status
/memory cloud diff
/memory cloud push
/memory cloud pull
/memory cloud conflicts
/memory cloud resolve project local
/memory cloud resolve global remote
/memory cloud on
/memory cloud off
```

先使用 diff 检查差异。选择 local 表示使用本地版本更新云端，remote 表示使用云端版本更新本地。resolve 只处理指定范围，会展示差异、请求确认并复查两端版本。

插件按仓库、分支、本地来源和云端路径，在本机 `memory-cloud-state.json` 保存双方最后一次一致的内容指纹。比较时忽略 CRLF 和 LF 的差异。

| 当前情况 | 推送或拉取行为 |
| --- | --- |
| 两端一致 | 不生成新提交 |
| 只有本地变化 | push 上传，pull 保留本地更新 |
| 只有云端变化 | pull 恢复，push 跳过并提示拉取 |
| 双方都有变化，或首次接入时两端非空且不同 | 暂停整个批次，保留两端版本，用 conflicts 和 resolve 处理 |
| 本地为空 | 不向云端传播删除。手动 pull 可取回云端内容 |
| 云端为空 | 不清空本地。新仓库可首次推送。以前同步过的云端文件被删除时需确认后才能恢复 |

- 云端项目继续使用 `projects/<项目目录名>/memory.md`，全局使用 `global.md`。有条目状态时附带 `memory.entries.json` 或 `global.entries.json`。本地历史、索引、向量、近期文件和订阅表不上传。**同名项目共用云端路径**，不同项目需先区分目录名。
- `cloud on` 开启自动推送。仅在会话空闲时检测到本地非空内容变化才尝试，间隔至少 60 秒。自动同步不会拉取或强制覆盖。更换仓库会关闭自动推送。
- 使用 Git 凭据管理器。工作区位于 agent 目录的 `memory-cloud`。同步前检查 origin 的唯一拉取与推送地址和当前分支。迁移仓库前备份并移走旧工作区。拉取从远端已提交版本读取，忽略未跟踪文件。
- 导出前检查路径和未提交改动。拒绝符号链接、目录联接、多重硬链接或异常提交。推送失败后可重试同一版本。若本地内容已经变化、分支分叉或有额外待推送提交，先检查并备份工作区，避免把已清空的版本带入远端历史。

## 维护和验证

`index.ts` 连接 Pi 的事件、命令和工具。`lib/repository.ts` 负责写入、版本和清空，`entries.ts` 负责身份和状态，`ranking.ts` 负责多来源排序，`injection-policy.ts` 判断自动注入证据，`retrieval.ts` 负责分页、预算和解释。`index-jobs.ts` 协调同一来源的索引任务，分批处理时重新核对原文和配置。云同步的版本判定、Git 操作和命令入口分别位于 `cloud-state.ts`、`cloud-git.ts` 和 `cloud-commands.ts`。

```bash
npm run typecheck
npm test
npm run eval:memory
npm run eval:memory -- --profile
```

`--profile` 额外构造 500 条合成记忆，执行 156 次默认文本检索，报告文件读取、排序和注入组装的总耗时中位数、P95 及决策摘要。在同一机器和临时目录环境下比较两次结果，决策摘要可用于核对候选顺序、分数、证据和跳过原因。

离线评测使用合成语料、固定关键词和模拟向量，在临时目录比较首位命中、前五命中、MRR、实际可见的答案和无关问题。模拟向量只验证融合流程，无法代表真实模型效果。回放已有评测时，提供完成的历史报告和本地存档仓库。若历史报告复用了先前的切片结果，用一个或多个 `--prior` 补齐模型输出。脚本校验题集和原文哈希，不访问报告中记录的原始路径，不重调模型。

```bash
node --experimental-strip-types scripts/eval-memory-offline.mjs --report <已完成报告> --archive <本机记忆仓库> --prior <早期报告>
```

安装本地模型后，可离线验证 Pi 加载、向量复用和完整性检查，并比较真实向量与关键词检索。评测用临时 agent 目录，不读取日常使用的配置。自定义目录和解释器可通过评测参数 `--model-dir`、`--python` 指定，集成测试分别使用 `PI_MEMORY_TEST_MODEL_DIR`、`PI_MEMORY_TEST_PYTHON`。

```bash
npm run test:memory-local
npm run eval:memory -- --local
```

历史回放也支持 `--local`。报告中 `local` 从原文建向量，`localWithKeywords` 复用已有关键词。合成评测的 `CrossLanguage` 组含 30 道英文正例和 40 道中英文无答案问题。`hitAt5` 统计手动检索前五名，`visible` 检查实际注入文本中是否出现答案，`emptyInjections` 统计无答案问题的空注入数。`localRuntime` 单列初始建库和基础题集向量查询的耗时。

真实整理评测使用 `scripts/eval-project-memory.mjs`，显式传入 `--live` 会调用本机默认模型。私有 cases JSON 的 projects 数组包含 name、source 和 queries。每道题包含 id、kind、query，正例另含匹配原文的 expected 正则。把私有题目和报告放在 Git 已忽略的 `.pi/evaluations/`。

```bash
node --experimental-strip-types scripts/eval-project-memory.mjs --live --cases .pi/evaluations/cases.json --output .pi/evaluations/report.json
```
