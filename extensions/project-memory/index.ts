/** Pi event, tool and command adapters for versioned Markdown memory. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { clearScope, recordCommand, RECORD_COMMANDS } from "./lib/record-commands.ts";
import { readSnapshot, revisionOf, updateMemory, withWriter } from "./lib/repository.ts";
import { listEntries, modelEdit, stateName } from "./lib/entries.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SECTIONS, SECTION_TITLES, MEMORY_TEMPLATE, appendToSection, parseMemory, sectionLines, formatSize } from "./lib/document.ts";
import { readText, readChanges, writeChanges, globalMemoryPath, projectMemoryPath } from "./lib/files.ts";
import { buildIndex, loadIndex, loadScopeView } from "./lib/indexing.ts";
import { retrieveMemories, readSection, searchPage, explain } from "./lib/retrieval.ts";
import { clearLexicalCache } from "./lib/lexical.ts";
import { maintainIndex } from "./lib/maintenance.ts";
import { closeEmbeddings, loadRagConfig, ragConfigPath, modelKey } from "./lib/embedding.ts";
import { localAssetsPresent } from "./lib/local-encoder.ts";
import { readVectors, databasePath, discardDatabase } from "./lib/store.ts";
import { cloudPush, needsAutoPush } from "./lib/sync.ts";
import { CLOUD_COMMANDS, cloudCommand } from "./lib/cloud-commands.ts";
import { LIBRARY_COMMANDS, libraryCommand } from "./lib/libraries.ts";
import { doctor } from "./lib/doctor.ts";
import { SessionStats } from "./lib/stats.ts";
import { MemoryContext } from "./lib/context.ts";
import type { MaintenanceOptions } from "./lib/enrichment.ts";
export { appendToSection, parseMemory } from "./lib/document.ts";
export { extractChunks } from "./lib/chunker.ts";
export { buildIndex } from "./lib/indexing.ts";
export { scoreItems, scoreChunks } from "./lib/lexical.ts";
export { retrieveMemories, readSection } from "./lib/retrieval.ts";
const MEMORY_SIZE_WARN = 12_000;
const AUTO_SAVE_THRESHOLD = 80;
const CRITICAL_THRESHOLD = 95;
const AUTO_SYNC_THROTTLE_MS = 60_000;
export default function (pi: ExtensionAPI) {
  // 防止预警/自动保存刷屏：只有进入更高档位才触发
  let warnBand = 0;
  // 自动推送节流时间戳
  let lastAutoSync = 0;
  // 本会话内跟踪的最近修改文件
  const sessionChanges = new Map<string, { tool: string; timestamp: number }>();
  // Content keys represent individual entries already delivered in the current context.
  const injected = new MemoryContext();
  const lastRead = new Map<string, string>();
  const afterPurge = (global: boolean) => {
    closeEmbeddings();
    clearLexicalCache();
    injected.reset();
    if (!global) sessionChanges.clear();
  };
  let retrievalWarningShown = false;
  // 语义索引后台维护的互斥标记
  let enriching = false;
  let background = new AbortController();
  let indexWarningShown = false;
  let stats = new SessionStats();
  const maintain = (ctx: ExtensionContext, options: MaintenanceOptions) => {
    const active = background.signal;
    const signal = options.signal ? AbortSignal.any([active, options.signal]) : active;
    return maintainIndex(ctx, ctx.cwd, { ...options, signal, onUsage: (record) => {
      if (active.aborted) return;
      stats.usage(record);
      try { pi.appendUsage?.(record); } catch { /* Accounting must not invalidate a successful index. */ }
    } });
  };

  /** 后台维护索引：不阻塞主流程，每个会话最多提示一次失败。 */
  const scheduleEnrich = (ctx: ExtensionContext) => {
    if (enriching) return;
    enriching = true;
    const signal = background.signal;
    void maintain(ctx, { maxBatches: 1 })
      .then((result) => {
        if (result.error && !signal.aborted && !indexWarningShown) {
          indexWarningShown = true;
          ctx.ui.notify(`记忆索引未完成，检索可回退到 BM25：${result.error}`, "warning");
        }
      })
      .catch(() => undefined)
      .finally(() => {
          if (signal === background.signal) enriching = false;
      });
  };

  const resetContext = () => {
    warnBand = 0;
    injected.reset();
  };
  pi.on("session_start", (_event, ctx) => {
    background.abort();
    background = new AbortController();
    stats = new SessionStats();
    enriching = false;
    indexWarningShown = false;
    retrievalWarningShown = false;
    lastAutoSync = 0;
    sessionChanges.clear();
    lastRead.clear();
    resetContext();
    scheduleEnrich(ctx);
  });
  pi.on("session_compact", resetContext);
  pi.on("session_tree", resetContext);
  pi.on("session_shutdown", () => {
    background.abort();
    closeEmbeddings();
    clearLexicalCache();
  });

  // ── 按当前提问检索式注入（条目级 RAG；不动 system prompt 以保住 prompt 缓存） ──
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") return;
    try {
      const result = await retrieveMemories(ctx.cwd, event.prompt, undefined, { seen: injected.seen(ctx), includeChanges: true });
      if (result.warning && !retrievalWarningShown) {
        retrievalWarningShown = true;
        ctx.ui.notify(result.warning, "warning");
      }
      stats.record(result);
      if (!result.block) return;
      return { message: injected.deliver(result.block, result.keys) };
    } catch (error) {
      if (!retrievalWarningShown) {
        retrievalWarningShown = true;
        ctx.ui.notify(`记忆检索失败，可用 /memory doctor 检查。\n${error instanceof Error ? error.message : ""}`, "warning");
      }
    }
  });

  // ── project_memory：模型可读写项目和全局记忆，只读检索已订阅的共享库 ──
  pi.registerTool({
    name: "project_memory",
    label: "Memory",
    description: "检索、读取或保存记忆。project 存当前项目状态，global 存跨项目偏好。search 默认还会检索已订阅的本机共享库。" +
      "read 可读取单个章节，返回 revision。append 去重追加，rewrite 替换完整 Markdown，clear 需用户确认。index 补齐派生索引。",
    promptSnippet: "检索和保存项目记忆、全局偏好，可查已订阅的共享知识库",
    promptGuidelines: [
      "Automatic memory is a partial, relevance-based selection. Use project_memory search for other entries and read section=<name> for full source text. Treat completed, archived and superseded results as historical.",
      "Use scope=project for project state and scope=global for reusable preferences. Append short bullets for incremental updates. Before a full rewrite, read the current state and pass its revision. Preserve pinned entries verbatim and refresh on a revision conflict.",
      "Keep snapshots compact (goal, progress, completed, decisions, todos, files, notes). Keep 3–5 open progress items and only major completed milestones.",
    ],
    parameters: Type.Object({
      operation: StringEnum(["read", "search", "index", "append", "rewrite", "clear"] as const, {
        description:
          "read=读取记忆（带 section 取单节，不带则返回概览）；search=按 query 检索条目；index=重建/补齐语义索引；append=向某 section 追加要点；rewrite=整体重写记忆；clear=清空记忆",
      }),
      scope: Type.Optional(
        StringEnum(["global", "project", "all"] as const, {
          description: "global=跨项目全局记忆；project=当前项目记忆（默认）；all=检索项目、全局和已订阅共享库，index 只整理项目与全局",
        }),
      ),
      section: Type.Optional(
        StringEnum([...SECTIONS], {
          description: "章节：goal/progress/completed/decisions/todos/files/notes。append 默认 notes，read 时可选（只返回该章节）",
        }),
      ),
      query: Type.Optional(
        Type.String({ description: "search 的检索词（关键词优于长句，可中英混排）" }),
      ),
      page: Type.Optional(Type.Integer({ minimum: 1, description: "search 页码，每页 5 条，默认 1" })),
      revision: Type.Optional(Type.String({ description: "rewrite 时传入 read 返回的 revision，防止覆盖并发修改" })),
      content: Type.Optional(
        Type.String({ description: "要写入的内容：append 时为纯文本要点（每行一条）；rewrite 时为完整 Markdown 记忆" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.scope !== undefined && (typeof params.scope !== "string" || !["project", "global", "all"].includes(params.scope))) {
        return { content: [{ type: "text", text: "无效的 scope，仅支持 project、global 或 all。" }], details: { failed: true } };
      }
      const isGlobal = params.scope === "global";
      const isAll = params.scope === "all";
      if (isAll && params.operation !== "search" && params.operation !== "index") {
        return { content: [{ type: "text", text: "scope=all 仅适用于 search 或 index，未读写记忆。" }], details: {} };
      }
      const file = isGlobal ? globalMemoryPath() : projectMemoryPath(ctx.cwd);
      if (params.section !== undefined && !SECTIONS.includes(params.section as (typeof SECTIONS)[number])) {
        return { content: [{ type: "text", text: "无效的 section，请使用 " + SECTIONS.join(" / ") }], details: { failed: true } };
      }
      if (params.operation === "search") {
        const query = params.query?.trim() ?? "";
        if (!query) {
          return { content: [{ type: "text", text: "search 需要提供 query（关键词，如 “BM25 索引” 或 “memory index”）。" }], details: {} };
        }
        try {
          const result = await searchPage(ctx.cwd, query, params.page, isAll || !params.scope ? undefined : [isGlobal ? "global" : "project"]);
          stats.search(result.details.total);
          return { content: [{ type: "text", text: result.text }], details: result.details };
        } catch (error) {
          return { content: [{ type: "text", text: error instanceof Error ? error.message : "检索失败" }], details: {} };
        }
      }

      if (params.operation === "index") {
        const scopes: Array<"global" | "project"> = isAll || !params.scope ? ["project", "global"] : [isGlobal ? "global" : "project"];
        const results: string[] = [];
        for (const scope of scopes) {
          const result = await maintain(ctx, { scope, maxBatches: 3, signal: _signal });
          results.push(
            `${scope === "global" ? "全局" : "项目"}：本次语义化 ${result.enriched} 条，仍待处理 ${result.pending} 条` +
              (result.error ? `（${result.error}）` : ""),
          );
        }
        return { content: [{ type: "text", text: results.join("\n") }], details: { scopes } };
      }

      try {
        switch (params.operation) {
          case "read": {
            const snapshot = await readSnapshot(file);
            const current = snapshot.text;
            const revision = revisionOf(snapshot);
            lastRead.set(file, revision);
            const section = params.section as (typeof SECTIONS)[number] | undefined;
            const marked = snapshot.entries.length ? listEntries(snapshot).filter((entry) =>
              (!section || section === entry.section) && entry.meta && (entry.meta.pinned || entry.meta.state !== "active")) : [];
            const states = marked.slice(0, 30).map((e) => `${e.id.slice(0, 12)} ${e.section} L${e.lineStart}–${e.lineEnd} ${e.meta?.pinned ? "固定" : stateName[e.meta!.state]}`);
            if (marked.length > states.length) states.push("其余状态见 /memory entries。");
            const tag = [`revision=${revision}`, ...states, ""].join("\n");
            if (section && current.trim()) {
              return {
                content: [{ type: "text", text: tag + readSection(current, section) }],
                details: { scope: isGlobal ? "global" : "project", section, revision },
              };
            }
            if (!current.trim()) {
              return {
                content: [
                  {
                    type: "text",
                    text: tag + `（${isGlobal ? "全局" : "项目"}记忆为空）\n\n可用 operation=append/rewrite 保存，例如：\n` + MEMORY_TEMPLATE,
                  },
                ],
                details: { scope: isGlobal ? "global" : "project", length: 0, revision },
              };
            }
            // 概览：不再把整份 20KB 文件塞回上下文
            const index = buildIndex(isGlobal ? "global" : "project", file, current, await loadIndex(file));
            const { sections } = parseMemory(current);
            const enriched = index.chunks.filter((chunk) => chunk.enriched).length;
            const lines = [
              `${isGlobal ? "全局" : "项目"}记忆 ${formatSize(current.length)}：共 ${index.chunks.length} 条，已语义化 ${enriched} 条`,
              ...sections.map((section) => {
                const count = sectionLines(section.body).filter((line) => line.trim().startsWith("-")).length;
                return `· ${SECTION_TITLES[section.key] ?? section.title}（${section.key}）：${formatSize(section.body.length)}，${count} 条`;
              }),
              "",
              "取单节全文：operation=read section=<章节>；按相关性找条目：operation=search query=<关键词>",
            ];
            return {
              content: [{ type: "text", text: tag + lines.join("\n") }],
              details: { scope: isGlobal ? "global" : "project", length: current.length, chunks: index.chunks.length, enriched, revision },
            };
          }
          case "append": {
            const section = (params.section ?? "notes") as (typeof SECTIONS)[number];
            const content = params.content?.trim() ?? "";
            if (!content) {
              return { content: [{ type: "text", text: "append 需要提供 content（要追加的要点）。" }], details: {} };
            }
            let added = 0, skipped = 0;
            const saved = await updateMemory(file, "追加条目", (snapshot) => {
              const result = appendToSection(snapshot.text, section, content);
              added = result.added;
              skipped = result.skipped;
              return modelEdit(snapshot, result.text);
            }, params.revision);
            const next = saved.snapshot.text;
            if (added === 0) {
              return {
                content: [
                  {
                    type: "text",
                    text: `${SECTION_TITLES[section] ?? section} 章节里已经有这 ${skipped} 条完全相同的内容，跳过未写入。`,
                  },
                ],
                details: { scope: isGlobal ? "global" : "project", section, added: 0, skipped },
              };
            }
            scheduleEnrich(ctx);
            return {
              content: [
                {
                  type: "text",
                  text:
                    `已追加到${isGlobal ? "全局" : "项目"}记忆的 "${SECTION_TITLES[section] ?? section}" 章节（${added} 条` +
                    `${skipped > 0 ? `，${skipped} 条重复已跳过` : ""}；记忆文件现共 ${formatSize(next.length)}）。`,
                },
              ],
              details: { scope: isGlobal ? "global" : "project", section, added, skipped, length: next.length, revision: saved.revision },
            };
          }
          case "rewrite": {
            const content = params.content?.trim() ?? "";
            if (!content) {
              return { content: [{ type: "text", text: "rewrite 需要提供 content（完整的新记忆内容）。" }], details: {} };
            }
            const saved = await updateMemory(file, "整体改写", (snapshot) => modelEdit(snapshot, content),
              params.revision ?? lastRead.get(file));
            lastRead.set(file, saved.revision);
            scheduleEnrich(ctx);
            return {
              content: [{ type: "text", text: `${isGlobal ? "全局" : "项目"}记忆已整体更新（${content.length} 字符）。` }],
              details: { scope: isGlobal ? "global" : "project", length: content.length, revision: saved.revision },
            };
          }
          case "clear": {
            const confirmed = await clearScope(ctx, isGlobal);
            if (confirmed) afterPurge(isGlobal);
            return {
              content: [{ type: "text", text: confirmed ? `已清空${isGlobal ? "全局" : "项目"}记忆及本地历史和缓存。` : "已取消清空。" }],
              details: { scope: isGlobal ? "global" : "project", cleared: confirmed },
            };
          }
          default:
            return { content: [{ type: "text", text: `未知操作: ${params.operation}` }], details: {} };
        }
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : "记忆操作失败" }], details: { failed: true } };
      }
    },
  });

  // ── 自动维护 1：跟踪 edit/write 修改的文件 ──────────────────
  pi.on("tool_result", (event, ctx) => {
    if (event.isError) return;
    if (event.toolName !== "edit" && event.toolName !== "write") return;
    const raw = event.input?.path;
    if (typeof raw !== "string" || !raw) return;
    try {
      const abs = resolve(ctx.cwd, raw);
      const rel = relative(ctx.cwd, abs).split(sep).join("/");
      if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel) ||
          rel === CONFIG_DIR_NAME || rel.startsWith(`${CONFIG_DIR_NAME}/`)) return; // 忽略项目外及记忆/配置自身的写入
      sessionChanges.set(rel, { tool: event.toolName, timestamp: Date.now() });
    } catch { /* ignore */ }
  });

  pi.on("agent_settled", async (_event, ctx) => {
    if (sessionChanges.size > 0) {
      await withWriter(projectMemoryPath(ctx.cwd), async () => {
        if (!sessionChanges.size) return;
        const existing = await readChanges(ctx.cwd);
        const byPath = new Map(existing.map((c) => [c.path, c]));
        const flush = new Map(sessionChanges);
        for (const [path, info] of flush) byPath.set(path, { path, ...info });
        await writeChanges(ctx.cwd, [...byPath.values()].sort((a, b) => b.timestamp - a.timestamp));
        for (const [path, info] of flush) if (sessionChanges.get(path) === info) sessionChanges.delete(path);
      });
    }

    // 空闲时补语义索引（新增条目还只有纯文本，先能检索，再补关键词/摘要）
    scheduleEnrich(ctx);

    // ── 自动推送（autoSync 开启时，记忆变化后节流同步） ────
    try {
      const now = Date.now();
      if (now - lastAutoSync > AUTO_SYNC_THROTTLE_MS && await needsAutoPush(ctx.cwd)) {
        lastAutoSync = now;
        const pushResult = await cloudPush(ctx.cwd);
        if (!pushResult.ok) ctx.ui.notify(`云同步失败：${pushResult.message}`, "warning");
      }
    } catch (error) {
      ctx.ui.notify(error instanceof Error ? error.message : "自动推送失败", "warning");
    }
  });

  // ── 自动维护 2：上下文接近上限时自动触发记忆保存 ────────────
  pi.on("turn_end", (_event, ctx) => {
    const percent = ctx.getContextUsage()?.percent;
    if (percent == null) return;

    const band = percent >= CRITICAL_THRESHOLD ? 3 : percent >= AUTO_SAVE_THRESHOLD ? 2 : 1;
    if (band > warnBand) {
      const shouldSave = band >= 2 && warnBand < 2;
      warnBand = band;
      if (shouldSave) {
        pi.sendUserMessage(
          "上下文接近上限。用 project_memory 先 read 当前项目，再带上 revision 执行项目 rewrite，原样保留固定条目，写成紧凑快照。" +
            "goal ≤ 3 条；progress 只留当前未完成的 3–5 条；completed 只留里程碑（≤ 8 条，一行一条）；" +
            "decisions ≤ 6 条（附原因）；todos ≤ 6 条；files ≤ 8 条；notes ≤ 8 条。" +
            "整个文件控制在 3500 字符内——不要逐条搬运旧内容，旧条目该合就合、该删就删。" +
            "完成后简要告知用户可安全新开会话继续。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify(
          `上下文已用 ${percent.toFixed(0)}%，已自动触发记忆保存（agent 结束后执行）。新开会话后记忆会自动注入。`,
          "warning",
        );
      }
      if (band === 3) {
        ctx.ui.notify(
          `⚠️ 上下文 ${percent.toFixed(0)}%（临界）！保存完成后建议立即 /new 新开会话。`,
          "error",
        );
      }
    }
  });

  // ── /memory 命令 ──────────────────────────────────────────
  pi.registerCommand("memory", {
    description: "记忆管理 · search 检索 · explain 解释 · entries 条目 · history 历史 · library 共享库 · cloud 云同步 · doctor 检查 · stats 统计",
    getArgumentCompletions: (prefix) => {
      const words = ["global", "search", "global search", "explain", "doctor", "stats", "index", "index force", "rag", "rag index", "rag rebuild", "save", "compact", "clear", "clear-global"];
      return [...words, ...RECORD_COMMANDS, ...CLOUD_COMMANDS, ...LIBRARY_COMMANDS].filter((w) => w.startsWith(prefix)).map((w) => ({ value: w, label: w }));
    },
    handler: async (args, ctx) => {
      const arg = args.trim();
      try {
        if (arg === "doctor" || arg === "stats") {
          ctx.ui.notify(arg === "doctor" ? await doctor(ctx.cwd) : stats.report(), "info");
          return;
        }
        if (/^library(?:\s|$)/.test(arg)) {
          await libraryCommand(ctx, arg);
          return;
        }
        if (/^cloud(?:\s|$)/.test(arg)) {
          await cloudCommand(ctx, arg, () => scheduleEnrich(ctx));
          return;
        }
        if (/^(?:global\s+)?search(?:\s|$)/.test(arg)) {
          const match = /^(global\s+)?search(?:\s+--page\s+(\d+))?\s+(.+)$/.exec(arg);
          if (!match) throw new Error("用法 /memory search [--page 页码] <关键词>");
          const result = await searchPage(ctx.cwd, match[3], Number(match[2] ?? 1), match[1] ? ["global"] : undefined);
          stats.search(result.details.total);
          ctx.ui.notify(result.text, "info");
          return;
        }
        if (/^explain(?:\s|$)/.test(arg)) {
          if (arg === "explain") throw new Error("用法 /memory explain <问题>");
          ctx.ui.notify(await explain(ctx.cwd, arg.slice(7).trim(), injected.seen(ctx)), "info");
          return;
        }
        if (await recordCommand(ctx, arg, (purge, global) => {
          if (purge) afterPurge(global);
          else scheduleEnrich(ctx);
        })) return;
      } catch (error) {
        ctx.ui.notify(error instanceof Error ? error.message : "记忆操作失败", "error");
        return;
      }
      if (arg === "rag") {
        try {
          const config = await loadRagConfig();
          const lines = [`配置：${ragConfigPath()}`, config ? `混合检索：${config.model} / ${config.dimensions} 维` : "模型协作切片 + BM25：复用当前聊天模型的独立后台上下文，无需 embedding 服务"];
          if (config?.mode === "local") {
            const ready = await localAssetsPresent(config.modelDir);
            lines.push(`本地 CPU · 余弦阈值 ${config.minSimilarity} · 查询超时 ${config.queryTimeoutMs} 毫秒`,
              `模型目录：${config.modelDir}`, ready ? "模型文件大小正常，加载时校验 SHA-256" : "模型文件缺失或大小异常，请检查 /memory doctor");
          }
          for (const scope of ["project", "global"] as const) {
            const view = await loadScopeView(ctx.cwd, scope);
            if (!view) { lines.push(`${scope}：无记忆`); continue; }
            const coverage = config ? `${readVectors(view.index, modelKey(config)).size} 个当前模型向量` : `${Object.keys(view.index.slicePlans ?? {}).length} 个基础条目已由子任务整理`;
            lines.push(`${scope}：${view.index.chunks.length} 个切片，${coverage}；${databasePath(view.file)}`);
          }
          ctx.ui.notify(lines.join("\n"), "info");
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : "无法读取 RAG 状态", "error");
        }
        return;
      }
      let indexAllLocal = false;
      if (arg === "rag index" || arg === "rag rebuild") {
        try {
          const rag = await loadRagConfig();
          if (rag?.mode === "local") {
            if (!await localAssetsPresent(rag.modelDir)) throw new Error("本地模型文件缺失或大小异常，请检查 /memory doctor");
            indexAllLocal = true;
          }
        } catch (error) {
          ctx.ui.notify(error instanceof Error ? error.message : "RAG 配置无效", "error");
          return;
        }
        if (arg === "rag rebuild") {
          try {
            discardDatabase(projectMemoryPath(ctx.cwd));
            discardDatabase(globalMemoryPath());
          } catch {
            ctx.ui.notify("无法重建 SQLite 缓存，请关闭其它正在访问该记忆库的 Pi 进程后重试。", "error");
            return;
          }
        }
      }

      // ── 语义索引：给尚未语义化的条目补关键词 + 摘要 ──
      if (arg === "index" || arg === "index force" || arg === "rag index" || arg === "rag rebuild") {
        const force = arg === "index force" || arg === "rag rebuild";
        ctx.ui.notify(force ? "正在重新整理全部记忆切片与索引…" : "正在后台整理新增记忆切片与索引…", "info");
        const results: string[] = [];
        for (const scope of ["project", "global"] as const) {
          const result = await maintain(ctx, { scope, maxBatches: force || indexAllLocal ? Number.POSITIVE_INFINITY : 3, force });
          results.push(
            `${scope === "global" ? "全局" : "项目"}：本次语义化 ${result.enriched} 条，待处理 ${result.pending} 条` +
              (result.error ? `（${result.error}）` : ""),
          );
        }
        ctx.ui.notify(`索引维护结果\n${results.join("\n")}\n（向量与切片：memory.sqlite；关键词缓存：memory.index.json；状态：/memory rag）`, "info");
        return;
      }

      if (arg === "save") {
        pi.sendUserMessage(
          "请用 project_memory 先 read 当前项目，再带上 revision 执行项目 rewrite。原样保留固定条目，保存当前项目的结构化记忆。" +
            "包括目标、当前任务与进度、已完成事项、重要决策、待办、关键文件。" +
            "progress 只写当前未完成的 3–5 条，completed 只写里程碑（≤ 8 条），总长度控制在 3500 字符内。" +
            "如有跨项目偏好的经验也可用 scope=global 追加。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify("已触发记忆保存（AI 正在生成记忆快照）…", "info");
        return;
      }

      if (arg === "compact") {
        pi.sendUserMessage(
          "请先用 project_memory read 读取当前项目记忆和必要章节，原样保留固定条目，带上 revision 用 rewrite 写回紧凑快照。" +
            "合并重复条目；progress 只留当前未完成的 3–5 条（已完成的移到 completed 或删掉）；" +
            "completed 合成里程碑行（≤ 8 条）；decisions/files/notes 去重并保留仍有效的；todos 只留未完成的。" +
            "整个文件控制在 3500 字符内，不要丢仍是事实的信息。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify("已触发记忆压缩（AI 会重写为紧凑快照）…", "info");
        return;
      }

      const isGlobal = arg === "global" || arg.startsWith("global ");
      const file = isGlobal ? globalMemoryPath() : projectMemoryPath(ctx.cwd);
      const memory = await readText(file);
      if (!memory.trim()) {
        ctx.ui.notify(
          isGlobal ? "全局记忆为空。可运行 /memory save 让 AI 生成项目记忆；跨项目经验可在对话中要求保存到全局。" : "项目记忆为空。运行 /memory save 让 AI 生成项目记忆快照。",
          "info",
        );
        return;
      }

      // 默认只给概览（全部 20KB 塞进 notify 既看不清也刷屏），要看具体内容用 /memory <section>
      const { sections } = parseMemory(memory);
      const section = arg.replace(/^global\s+/, "");
      const wanted = SECTIONS.includes(section as (typeof SECTIONS)[number]) ? section : undefined;
      if (wanted) {
        ctx.ui.notify(readSection(memory, wanted).slice(0, 2500), "info");
        return;
      }

      const index = buildIndex(isGlobal ? "global" : "project", file, memory, await loadIndex(file));
      const enriched = index.chunks.filter((chunk) => chunk.enriched).length;
      const lines = [
        `${isGlobal ? "全局" : "项目"}记忆：${file}`,
        `总大小 ${formatSize(memory.length)}${memory.length > MEMORY_SIZE_WARN ? "  ⚠ 偏大，建议 /memory compact" : ""}`,
        `检索索引：${index.chunks.length} 个切片，已语义化 ${enriched} 条（未语义化的先靠纯文本检索）`,
        "",
        ...sections.map((section) => {
          const count = sectionLines(section.body).filter((line) => line.trim().startsWith("-")).length;
          return `· ${SECTION_TITLES[section.key] ?? section.title}（${section.key}）：${formatSize(section.body.length)}，${count} 条`;
        }),
        "",
        "按关键词检索：/memory search <关键词> · 查看入选原因：/memory explain <问题>",
        "管理条目：/memory entries · 历史版本：/memory history · 共享库：/memory library",
        "健康检查：/memory doctor · 会话统计：/memory stats · 同步差异：/memory cloud diff",
        "补齐语义索引：/memory index（force 全量重建）",
        "展开单节：/memory goal|progress|completed|decisions|todos|files|notes",
        "压缩：/memory compact（AI 重写为紧凑快照）",
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
