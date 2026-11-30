/**
 * 会话自动命名
 *
 * 在第一条用户消息到达后，让模型生成一个简短的会话标题，
 * 让 /resume 时一眼看清历史会话内容，无需手动 /name。
 *
 * 流程：
 *   1. before_agent_start 时缓存首条 prompt，异步触发命名（不 await，不阻塞 agent 启动）
 *   2. 提示词让模型用 ≤15 个字概括请求核心（硬上限 25 字，超出截断加省略号）
 *   3. 仅当会话尚无名称时设置（不覆盖 /name 或 --name 手动设置）
 *   4. 每个会话仅生效一次，API 失败时静默跳过
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  let named = false;
  let namingInFlight = false;
  let generation = 0;
  let pending: AbortController | undefined;

  const reset = () => {
    generation += 1;
    pending?.abort();
    pending = undefined;
    named = false;
    namingInFlight = false;
  };
  pi.on("session_start", reset);
  pi.on("session_shutdown", reset);

  pi.on("before_agent_start", async (event, ctx) => {
    // pi 1.2 起该事件也会由 pi.sendMessage(triggerTurn) 的 custom 消息触发，
    // 此时没有 prompt，只应给用户发起的运行命名。
    if (event.messageType !== "user") return;
    if (named) return;
    if (pi.getSessionName()) {
      named = true;
      return;
    }
    if (namingInFlight) return;

    // 先确认模型可用再占位，否则模型暂不可用时会让本次会话永久失去命名机会
    const model = ctx.model;
    const modelRegistry = ctx.modelRegistry;
    if (!model) return;
    namingInFlight = true;
    named = true; // 每个会话只尝试一次，失败也不重复请求
    const currentGeneration = generation;
    const sessionId = ctx.sessionManager.getSessionId();
    const controller = new AbortController();
    pending = controller;

    // 异步触发命名，不 await —— 不阻塞 agent 启动
    const prompt = event.prompt;
    void (async () => {
      try {
        const result = await modelRegistry.complete(model, {
          systemPrompt: "用简短的标题概括用户请求（不超过 15 个字）。只输出标题，不要多余内容。",
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        }, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]), maxTokens: 128 });
        const title = extractTitle(result);
        if (title && !controller.signal.aborted && currentGeneration === generation &&
            ctx.sessionManager.getSessionId() === sessionId && !pi.getSessionName()) {
          pi.setSessionName(title);
        }
      } catch {
        // API 失败时静默跳过
      } finally {
        if (currentGeneration === generation) {
          namingInFlight = false;
          pending = undefined;
        }
      }
    })();
  });
}

/** 从模型回复中提取纯文本标题 */
function extractTitle(msg: { content: Array<{ type: string; text?: string }> }): string | undefined {
  const text = msg.content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("")
    .replace(/["「」『』]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  const characters = Array.from(text);
  return characters.length <= 25 ? text : characters.slice(0, 25).join("") + "…";
}
