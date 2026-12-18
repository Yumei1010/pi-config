/**
 * 会话自动命名
 *
 * 在第一条用户消息到达后，让模型生成一个简短的会话标题，
 * 让 /resume 时一眼看清历史会话内容，无需手动 /name。
 *
 * 流程：
 *   1. before_agent_start 时异步触发命名（不阻塞 agent 启动）
 *   2. 提示词让模型用 ≤15 个字概括请求核心（硬上限 25 字，超出截断加省略号）
 *   3. 仅当会话尚无名称时设置（不覆盖 /name 或 --name 手动设置）
 *   4. 每个会话仅生效一次，API 失败时静默跳过
 */

import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let attempted = false;
  let pending: AbortController | undefined;

  const cancel = () => {
    pending?.abort();
    pending = undefined;
  };
  pi.on("session_start", () => {
    cancel();
    attempted = false;
  });
  pi.on("session_shutdown", cancel);
  // 清空名称也是明确的用户选择。
  pi.on("session_info_changed", () => {
    attempted = true;
    cancel();
  });

  pi.on("before_agent_start", (event, ctx) => {
    if (event.messageType !== "user" || attempted) return;
    const model = ctx.model;
    if (!model || !event.prompt.trim()) return;
    attempted = true;

    // 事件先于当前 prompt 入库。恢复、重载和分叉时用已有记录判断，避免拿追问当首条消息。
    if (pi.getSessionName() || ctx.sessionManager.getEntries().some((entry) =>
      entry.type === "session_info" || (entry.type === "message" && entry.message.role === "user")
    )) return;

    const modelRegistry = ctx.modelRegistry;
    const sessionId = ctx.sessionManager.getSessionId();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
    pending = controller;

    // 异步触发命名，不 await —— 不阻塞 agent 启动
    const prompt = event.prompt;
    void (async () => {
      try {
        const result = await modelRegistry.complete(model, {
          systemPrompt: "用简短的标题概括用户请求（不超过 15 个字）。只输出标题，不要多余内容。",
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        }, { signal, maxTokens: 128 });
        if (signal.aborted || ctx.sessionManager.getSessionId() !== sessionId) return;
        if (result.stopReason && result.stopReason !== "stop") return;

        // 独立的模型调用不会写入主对话消息。通过 Pi 记录用量，保持 /session 和状态栏一致。
        if (result.usage) {
          pi.appendUsage?.({
            kind: "session-auto-name",
            provider: result.provider,
            model: result.responseModel ?? result.model,
            usage: result.usage,
          });
        }
        const title = extractTitle(result);
        if (title && !pi.getSessionName()) {
          pending = undefined;
          pi.setSessionName(title);
        }
      } catch {
        // API 失败时静默跳过
      } finally {
        if (pending === controller) pending = undefined;
      }
    })();
  });
}

/** 从模型回复中提取纯文本标题 */
function extractTitle(msg: { content: Array<{ type: string; text?: string }> }): string | undefined {
  const text = stripVTControlCharacters(msg.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join(""))
    .replace(/["「」『』]/g, "")
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim();
  if (!text) return undefined;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text);
  const characters = Array.from(segments, ({ segment }) => segment);
  return characters.length <= 25 ? text : characters.slice(0, 24).join("") + "…";
}
