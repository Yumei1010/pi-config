/** Project Memory v4: Markdown source + SQLite chunks + optional hybrid retrieval. */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CONFIG_DIR_NAME, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { SECTIONS, SECTION_TITLES, MEMORY_TEMPLATE, appendToSection, parseMemory, sectionLines, formatSize, hashText } from "./lib/document.ts";
import { readText, writeText, readChanges, writeChanges, globalMemoryPath, projectMemoryPath } from "./lib/files.ts";
import { buildIndex, loadIndex, loadScopeView } from "./lib/indexing.ts";
import { retrieveMemories, readSection, searchMemories } from "./lib/retrieval.ts";
import { maintainIndex } from "./lib/maintenance.ts";
import { loadRagConfig, ragConfigPath, modelKey } from "./lib/embedding.ts";
import { readVectors, databasePath, discardDatabase } from "./lib/store.ts";
import { cloudPush, cloudPull, cloudStatus, loadCloudConfig, saveCloudConfig } from "./lib/sync.ts";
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
  // 本会话上一次注入的检索结果 hash（内容相同就不重复注入，避免刷 token）
  let lastInjectedHash = "";
  // 语义索引后台维护的互斥标记
  let enriching = false;
  let background = new AbortController();
  let indexWarningShown = false;

  /** 后台维护索引：不阻塞主流程，每个会话最多提示一次失败。 */
  const scheduleEnrich = (ctx: ExtensionContext) => {
    if (enriching) return;
    enriching = true;
    const signal = background.signal;
    void maintainIndex(ctx, ctx.cwd, { maxBatches: 1, signal })
      .then((result) => {
        if (result.error && !signal.aborted && !indexWarningShown) {
          indexWarningShown = true;
          ctx.ui.notify(`记忆索引未完成，检索可回退到 BM25：${result.error}`, "warning");
        }
      })
      .catch(() => undefined)
      .finally(() => {
        enriching = false;
      });
  };

  pi.on("session_start", (_event, ctx) => {
    background.abort();
    background = new AbortController();
    indexWarningShown = false;
    warnBand = 0;
    sessionChanges.clear();
    lastInjectedHash = "";
    scheduleEnrich(ctx);
  });
  pi.on("session_shutdown", () => background.abort());

  // ── 按当前提问检索式注入（条目级 RAG；不动 system prompt 以保住 prompt 缓存） ──
  pi.on("before_agent_start", async (event, ctx) => {
    if (event.messageType !== "user") return;
    const query = event.prompt;
    const retrieval = await retrieveMemories(ctx.cwd, query);

    const parts: string[] = [];
    if (retrieval.block) parts.push(retrieval.block);

    const changes = await readChanges(ctx.cwd);
    if (changes.length > 0) {
      const lines = changes
        .slice(0, 8)
        .map((c) => `- ${c.path}（${new Date(c.timestamp).toLocaleString().slice(5, 16)}，${c.tool}）`);
      parts.push(`## 最近修改的文件（自动跟踪）\n\n${lines.join("\n")}`);
    }

    if (parts.length === 0) {
      const hint =
        "（本轮未检索到相关记忆：可用 project_memory search/read 查阅其它条目，或 append/rewrite 保存项目状态。）";
      if (lastInjectedHash === hint) return;
      lastInjectedHash = hint;
      return { message: { customType: "project-memory", content: hint, display: false } };
    }

    const footer =
      "\n\n（以上为按当前提问从记忆库检索出的条目；需要其它部分用 project_memory operation=search query=… 或 operation=read section=<章节>。）";
    const content = parts.join("\n\n") + footer;
    const hash = hashText(content);
    if (hash === lastInjectedHash) return;
    lastInjectedHash = hash;

    return { message: { customType: "project-memory", content, display: false } };
  });

  // ── LLM 工具：project_memory（支持 global / project 两级） ──
  pi.registerTool({
    name: "project_memory",
    label: "Memory",
    description:
      "读取/检索/追加/重写或清空记忆。记忆分两级：scope=global 为跨项目全局记忆（长期偏好、经验、习惯，存 ~/.pi/agent/memory.md）；scope=project 为当前项目记忆（目标/进度/决策/待办/关键文件，存 .pi/memory.md，同项目多会话共享）。" +
      "每次提问已按相关性自动检索注入部分条目；默认由当前模型的后台子任务协作切片和提炼关键词，无需 embedding 服务。search 检索条目，read 取单个章节全文，index 补齐索引。" +
      "章节：goal(目标) progress(当前任务) completed(已完成) decisions(决策) todos(待办) files(关键文件) notes(备注)。" +
      "append 会自动跳过与已有条目完全重复的内容。",
    promptSnippet: "跨会话检索/保存记忆（按相关性检索；全局偏好 + 项目目标/进度/决策/待办）",
    promptGuidelines: [
      "Injected memory is retrieval-based: only the entries relevant to the current question are shown. When you need different memory, call operation=search with concrete keywords (not a full sentence) or operation=read with a section name; never assume the injected subset is the whole memory.",
      "Use project_memory to save important project state (goals, progress, decisions, todos, key files) when completing a milestone, when the context is nearly full, or when the user asks to remember or save progress. Use scope=project for project state; use scope=global for cross-project preferences, reusable techniques, and coding habits.",
      "Use operation=append to add a few bullets to an existing section (identical bullets are skipped automatically); use operation=rewrite to replace the whole memory with a fresh snapshot (structure: 目标/当前任务/已完成/决策/待办/关键文件/备注). Keep rewrites compact: progress 3-5 open items, completed milestones only, whole file under ~3500 characters.",
    ],
    parameters: Type.Object({
      operation: StringEnum(["read", "search", "index", "append", "rewrite", "clear"] as const, {
        description:
          "read=读取记忆（带 section 取单节，不带则返回概览）；search=按 query 检索条目；index=重建/补齐语义索引；append=向某 section 追加要点；rewrite=整体重写记忆；clear=清空记忆",
      }),
      scope: Type.Optional(
        StringEnum(["global", "project", "all"] as const, {
          description: "global=跨项目全局记忆；project=当前项目记忆（默认）；all=两级都算（search/index 可用）",
        }),
      ),
      section: Type.Optional(
        StringEnum([...SECTIONS], {
          description: "章节：goal/progress/completed/decisions/todos/files/notes。append 时必填，read 时可选（只返回该章节）",
        }),
      ),
      query: Type.Optional(
        Type.String({ description: "search 的检索词（关键词优于长句，可中英混排）" }),
      ),
      content: Type.Optional(
        Type.String({ description: "要写入的内容：append 时为纯文本要点（每行一条）；rewrite 时为完整 Markdown 记忆" }),
      ),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const isGlobal = params.scope === "global";
      const isAll = params.scope === "all";
      const file = isGlobal ? globalMemoryPath() : projectMemoryPath(ctx.cwd);

      if (params.operation === "search") {
        const query = params.query?.trim() ?? "";
        if (!query) {
          return { content: [{ type: "text", text: "search 需要提供 query（关键词，如 “BM25 索引” 或 “memory index”）。" }], details: {} };
        }
        const scoped: Array<"global" | "project"> = isAll || !params.scope ? ["project", "global"] : [isGlobal ? "global" : "project"];
        const hits = await searchMemories(ctx.cwd, query, scoped);
        if (hits.length === 0) {
          return {
            content: [{ type: "text", text: `没有命中 “${query}” 的条目。（换个关键词，或 operation=read 看章节概览）` }],
            details: { query, hits: 0 },
          };
        }
        const lines = hits.map((hit, index) => {
          const scope = hit.scope === "global" ? "全局" : "项目";
          const section = SECTION_TITLES[hit.section] ?? hit.section;
          return `${index + 1}. [${scope}/${section}] ${hit.text}\n来源：${hit.sourcePath}:${hit.lineStart}-${hit.lineEnd} [${hit.id.slice(0, 12)}]`;
        });
        return {
          content: [{ type: "text", text: `检索 “${query}”（${hits.length} 条）：\n\n${lines.join("\n")}` }],
          details: { query, hits: hits.length },
        };
      }

      if (params.operation === "index") {
        const scopes: Array<"global" | "project"> = isAll || !params.scope ? ["project", "global"] : [isGlobal ? "global" : "project"];
        const results: string[] = [];
        for (const scope of scopes) {
          const result = await maintainIndex(ctx, ctx.cwd, { scope, maxBatches: 3 });
          results.push(
            `${scope === "global" ? "全局" : "项目"}：本次语义化 ${result.enriched} 条，仍待处理 ${result.pending} 条` +
              (result.error ? `（${result.error}）` : ""),
          );
        }
        return { content: [{ type: "text", text: results.join("\n") }], details: { scopes } };
      }

      return withFileMutationQueue(file, async () => {
        const current = await readText(file);

        switch (params.operation) {
          case "read": {
            const section = params.section as (typeof SECTIONS)[number] | undefined;
            if (section && current.trim()) {
              return {
                content: [{ type: "text", text: readSection(current, section) }],
                details: { scope: isGlobal ? "global" : "project", section },
              };
            }
            if (!current.trim()) {
              return {
                content: [
                  {
                    type: "text",
                    text: `（${isGlobal ? "全局" : "项目"}记忆为空）\n\n可用 operation=append/rewrite 保存，例如：\n` + MEMORY_TEMPLATE,
                  },
                ],
                details: { scope: isGlobal ? "global" : "project", length: 0 },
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
              content: [{ type: "text", text: lines.join("\n") }],
              details: { scope: isGlobal ? "global" : "project", length: current.length, chunks: index.chunks.length, enriched },
            };
          }
          case "append": {
            const section = (params.section ?? "notes") as (typeof SECTIONS)[number];
            const content = params.content?.trim() ?? "";
            if (!content) {
              return { content: [{ type: "text", text: "append 需要提供 content（要追加的要点）。" }], details: {} };
            }
            const { text: next, added, skipped } = appendToSection(current, section, content);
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
            await writeText(file, next);
            scheduleEnrich(ctx);
            return {
              content: [
                {
                  type: "text",
                  text:
                    `已追加到${isGlobal ? "全局" : "项目"}记忆的 "${SECTION_TITLES[section] ?? section}" 章节（${added} 条` +
                    `${skipped > 0 ? `，${skipped} 条重复已跳过` : ""}；该节现共 ${formatSize(next.length)}）。`,
                },
              ],
              details: { scope: isGlobal ? "global" : "project", section, added, skipped, length: next.length },
            };
          }
          case "rewrite": {
            const content = params.content?.trim() ?? "";
            if (!content) {
              return { content: [{ type: "text", text: "rewrite 需要提供 content（完整的新记忆内容）。" }], details: {} };
            }
            await writeText(file, content);
            scheduleEnrich(ctx);
            return {
              content: [{ type: "text", text: `${isGlobal ? "全局" : "项目"}记忆已整体更新（${content.length} 字符）。` }],
              details: { scope: isGlobal ? "global" : "project", length: content.length },
            };
          }
          case "clear": {
            await writeText(file, "");
            lastInjectedHash = "";
            return { content: [{ type: "text", text: `${isGlobal ? "全局" : "项目"}记忆已清空。` }], details: {} };
          }
          default:
            return { content: [{ type: "text", text: `未知操作: ${params.operation}` }], details: {} };
        }
      });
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
      const existing = await readChanges(ctx.cwd);
      const byPath = new Map(existing.map((c) => [c.path, c]));
      for (const [path, info] of sessionChanges) {
        byPath.set(path, { path, tool: info.tool, timestamp: info.timestamp });
      }
      const merged = Array.from(byPath.values()).sort((a, b) => b.timestamp - a.timestamp);
      await writeChanges(ctx.cwd, merged);
      sessionChanges.clear();
    }

    // 空闲时补语义索引（新增条目还只有纯文本，先能检索，再补关键词/摘要）
    scheduleEnrich(ctx);

    // ── 自动推送（autoSync 开启时，记忆变化后节流同步） ────
    try {
      const config = await loadCloudConfig();
      if (config?.autoSync) {
        const now = Date.now();
        if (now - lastAutoSync > AUTO_SYNC_THROTTLE_MS) {
          lastAutoSync = now;
          const pushResult = await cloudPush(ctx.cwd);
          if (!pushResult.ok) {
            ctx.ui.notify(`云同步失败：${pushResult.message}`, "warning");
          }
        }
      }
    } catch { /* ignore */ }
  });

  // ── 自动维护 2：上下文接近上限时自动触发记忆保存 ────────────
  pi.on("turn_end", (_event, ctx) => {
    const percent = ctx.getContextUsage()?.percent;
    if (percent == null) return;

    const band = percent >= CRITICAL_THRESHOLD ? 3 : percent >= AUTO_SAVE_THRESHOLD ? 2 : 1;
    if (band > warnBand) {
      warnBand = band;
      if (band >= 2) {
        pi.sendUserMessage(
          "上下文使用率即将达到上限。请立即用 project_memory 工具（scope=project, operation=rewrite）把项目状态写成**紧凑**快照：" +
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
    description: "记忆：/memory 概览 · search 检索 · rag 整理子任务状态 · index 协作切片 · global 全局 · save 保存 · compact 压缩 · clear 清空 · cloud 云同步",
    getArgumentCompletions: (prefix) => {
      const words = ["global", "search", "index", "index force", "rag", "rag index", "rag rebuild", "save", "compact", "clear", "clear-global", "cloud", "cloud set", "cloud push", "cloud pull", "cloud status", "cloud on", "cloud off"];
      return words.filter((w) => w.startsWith(prefix)).map((w) => ({ value: w, label: w }));
    },
    handler: async (args, ctx) => {
      const arg = args.trim();
      if (arg === "rag") {
        try {
          const config = await loadRagConfig();
          const lines = [`配置：${ragConfigPath()}`, config ? `混合检索：${config.model} / ${config.dimensions} 维` : "模型协作切片 + BM25：复用当前聊天模型的独立后台上下文，无需 embedding 服务"];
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
      if (arg === "rag index" || arg === "rag rebuild") {
        try {
          await loadRagConfig(); // Validate optional vector config; the default agent mode needs no endpoint.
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

      // ── 检索：手动用关键词找条目（自动注入只给最相关的几条） ──
      if (arg === "search" || arg.startsWith("search ")) {
        const query = arg.slice("search".length).trim();
        if (!query) {
          ctx.ui.notify("用法：/memory search <关键词>，例如 /memory search BM25 索引", "info");
          return;
        }
        const retrieval = await retrieveMemories(ctx.cwd, query, 10);
        if (retrieval.hits.length === 0) {
          ctx.ui.notify(`没有命中 “${query}” 的条目。`, "info");
          return;
        }
        const lines = retrieval.hits.map((hit) => {
          const scope = hit.scope === "global" ? "全局" : "项目";
          const section = SECTION_TITLES[hit.section] ?? hit.section;
          return `· [${scope}/${section}] ${hit.text}`;
        });
        ctx.ui.notify([`检索 “${query}”（${lines.length} 条）：`, ...lines].join("\n").slice(0, 3000), "info");
        return;
      }

      // ── 语义索引：给尚未语义化的条目补关键词 + 摘要 ──
      if (arg === "index" || arg === "index force" || arg === "rag index" || arg === "rag rebuild") {
        const force = arg === "index force" || arg === "rag rebuild";
        ctx.ui.notify(force ? "正在重新整理全部记忆切片与索引…" : "正在后台整理新增记忆切片与索引…", "info");
        const results: string[] = [];
        for (const scope of ["project", "global"] as const) {
          const result = await maintainIndex(ctx, ctx.cwd, { scope, maxBatches: force ? Number.POSITIVE_INFINITY : 3, force });
          results.push(
            `${scope === "global" ? "全局" : "项目"}：本次语义化 ${result.enriched} 条，待处理 ${result.pending} 条` +
              (result.error ? `（${result.error}）` : ""),
          );
        }
        ctx.ui.notify(`索引维护结果\n${results.join("\n")}\n（向量与切片：memory.sqlite；关键词缓存：memory.index.json；状态：/memory rag）`, "info");
        return;
      }

      // ── 云同步子命令 ──────────────────────────────────────
      if (arg.startsWith("cloud")) {
        const sub = arg.slice("cloud".length).trim();
        if (sub === "set") {
          ctx.ui.notify("用法：/memory cloud set <私有仓库URL>，例如 /memory cloud set https://github.com/你/记忆仓库.git", "info");
          return;
        }
        if (sub.startsWith("set ")) {
          const repoUrl = sub.slice(4).trim();
          const validUrl = /^(https?:|git@|file:)/.test(repoUrl) || /^[a-zA-Z]:[\\/]/.test(repoUrl);
          if (!validUrl) {
            ctx.ui.notify(`仓库地址无效：${repoUrl}（需 http(s):// 或 git@ 或本地路径）`, "error");
            return;
          }
          const prev = await loadCloudConfig();
          await saveCloudConfig({ repoUrl, autoSync: prev?.autoSync ?? false });
          ctx.ui.notify(`已配置云端记忆仓库：${repoUrl}\n首次推送请运行 /memory cloud push（私有仓库需已配置 git 凭据/代理）`, "info");
          return;
        }
        if (sub === "push" || sub === "sync") {
          ctx.ui.notify("正在推送记忆到云端…", "info");
          const result = await cloudPush(ctx.cwd);
          ctx.ui.notify(result.message, result.ok ? "info" : "error");
          return;
        }
        if (sub === "pull") {
          ctx.ui.notify("正在从云端拉取记忆…", "info");
          const result = await cloudPull(ctx.cwd);
          ctx.ui.notify(result.message, result.ok ? "info" : "error");
          return;
        }
        if (sub === "status") {
          ctx.ui.notify(await cloudStatus(ctx.cwd), "info");
          return;
        }
        if (sub === "on") {
          const config = await loadCloudConfig();
          if (!config) { ctx.ui.notify("未配置云端仓库。先运行 /memory cloud set <URL>", "error"); return; }
          await saveCloudConfig({ ...config, autoSync: true });
          ctx.ui.notify("自动推送已开启：记忆变化后自动同步到云端。", "info");
          return;
        }
        if (sub === "off") {
          const config = await loadCloudConfig();
          if (config) await saveCloudConfig({ ...config, autoSync: false });
          ctx.ui.notify("自动推送已关闭。", "info");
          return;
        }
        ctx.ui.notify("用法：/memory cloud set <URL> · push · pull · status · on · off", "info");
        return;
      }

      if (arg === "save") {
        pi.sendUserMessage(
          "请使用 project_memory 工具（scope=project, operation=rewrite）把当前项目的状态保存为结构化项目记忆：" +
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
          "请把项目记忆（.pi/memory.md）压缩成紧凑快照，用 project_memory 工具 operation=rewrite 整体写回：" +
            "合并重复条目；progress 只留当前未完成的 3–5 条（已完成的移到 completed 或删掉）；" +
            "completed 合成里程碑行（≤ 8 条）；decisions/files/notes 去重并保留仍有效的；todos 只留未完成的。" +
            "整个文件控制在 3500 字符内，不要丢仍是事实的信息。如全局记忆也有冗余，用 scope=global 一并压缩。",
          { deliverAs: "followUp" },
        );
        ctx.ui.notify("已触发记忆压缩（AI 会重写为紧凑快照）…", "info");
        return;
      }

      if (arg === "clear") {
        const ok = await ctx.ui.confirm("清空项目记忆", `确定要清空 ${projectMemoryPath(ctx.cwd)} 吗？此操作不可撤销。`);
        if (!ok) return;
        await writeText(projectMemoryPath(ctx.cwd), "");
        ctx.ui.notify("项目记忆已清空。", "info");
        return;
      }

      if (arg === "clear-global") {
        const ok = await ctx.ui.confirm("清空全局记忆", `确定要清空 ${globalMemoryPath()} 吗？此操作不可撤销。`);
        if (!ok) return;
        await writeText(globalMemoryPath(), "");
        ctx.ui.notify("全局记忆已清空。", "info");
        return;
      }

      const isGlobal = arg === "global";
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
      const wanted = SECTIONS.includes(arg as (typeof SECTIONS)[number]) ? arg : undefined;
      if (wanted) {
        ctx.ui.notify(readSection(memory, wanted).slice(0, 2500), "info");
        return;
      }

      const index = buildIndex(isGlobal ? "global" : "project", file, memory, await loadIndex(file));
      const enriched = index.chunks.filter((chunk) => chunk.enriched).length;
      const lines = [
        `${isGlobal ? "全局" : "项目"}记忆：${file}`,
        `总大小 ${formatSize(memory.length)}${memory.length > MEMORY_SIZE_WARN ? "  ⚠ 偏大，建议 /memory compact" : ""}`,
        `检索索引：${index.chunks.length} 条条目，已语义化 ${enriched} 条（未语义化的先靠纯文本检索）`,
        "",
        ...sections.map((section) => {
          const count = sectionLines(section.body).filter((line) => line.trim().startsWith("-")).length;
          return `· ${SECTION_TITLES[section.key] ?? section.title}（${section.key}）：${formatSize(section.body.length)}，${count} 条`;
        }),
        "",
        "按关键词检索：/memory search <关键词>",
        "补齐语义索引：/memory index（force 全量重建）",
        "展开单节：/memory goal|progress|completed|decisions|todos|files|notes",
        "压缩：/memory compact（AI 重写为紧凑快照）",
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
