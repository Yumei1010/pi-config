import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import autoName from "../extensions/session-auto-name/index.ts";
import statusline from "../extensions/minimal-statusline/index.ts";

function harness(sessionManager = SessionManager.inMemory()) {
  const handlers = new Map();
  const statuses = new Map();
  const ctx = {
    sessionManager,
    model: { provider: "test", id: "router", contextWindow: 1000 },
    modelRegistry: {},
    getContextUsage: () => ({ percent: 10, contextWindow: 1000 }),
    ui: {
      theme: { fg: (_color, text) => text },
      setStatus: (key, value) => statuses.set(key, value),
    },
  };
  function emit(type, data = {}) {
    for (const handler of handlers.get(type) ?? []) handler({ type, ...data }, ctx);
  }
  const pi = {
    on(type, handler) {
      if (!handlers.has(type)) handlers.set(type, []);
      handlers.get(type).push(handler);
    },
    appendUsage: ({ kind, model, provider, usage }) => sessionManager.appendUsage(kind, provider, model, usage),
    getSessionName: () => sessionManager.getSessionName(),
    setSessionName(name) {
      sessionManager.appendSessionInfo(name);
      emit("session_info_changed", { name: sessionManager.getSessionName() });
    },
  };
  statusline(pi);
  autoName(pi);
  emit("session_start");
  return { ctx, statuses, emit, pi, prompt: (prompt) => emit("before_agent_start", { messageType: "user", prompt }) };
}

function usage(input, output, cacheRead = 0) {
  return { input, output, cacheRead, cacheWrite: 0, totalTokens: input + output + cacheRead, cost: { total: input / 1000 } };
}

test("statusline includes independent usage and summaries without changing the latest assistant cache ratio", () => {
  const session = SessionManager.inMemory();
  const id = session.appendMessage({ role: "assistant", content: [], usage: usage(20, 1, 80) });
  session.appendMessage({ role: "toolResult", content: [], usage: usage(10, 2) });
  session.appendCompaction("summary", id, 100, undefined, false, usage(30, 3));
  session.branchWithSummary(id, "branch", undefined, false, usage(40, 4));
  session.appendUsage("cache_warm", "test", "m", usage(50, 5));
  const h = harness(session);
  h.emit("session_tree");
  assert.equal(h.statuses.get("s3"), "输入 150");
  assert.equal(h.statuses.get("s4"), "输出 15");
  assert.equal(h.statuses.get("s5"), "缓存命中 80.0%");
  assert.equal(h.statuses.get("s6"), "$0.150");
});

test("statusline uses the effective context window even when compaction cleared the estimate", () => {
  const h = harness();
  h.ctx.getContextUsage = () => ({ percent: 25, contextWindow: 128000 });
  h.emit("agent_end");
  assert.equal(h.statuses.get("s2"), "上下文 25.0%/128k");
  h.ctx.getContextUsage = () => ({ percent: null, contextWindow: 128000 });
  h.emit("session_compact");
  assert.equal(h.statuses.get("s2"), "上下文 ?/128k");
});

test("automatic naming never retries an earlier user message or overrides a cleared name after reload", () => {
  for (const prior of ["message", "cleared"]) {
    const session = SessionManager.inMemory();
    if (prior === "message") session.appendMessage({ role: "user", content: "first" });
    else session.appendSessionInfo("");
    const h = harness(session);
    let calls = 0;
    h.ctx.modelRegistry.complete = async () => { calls++; };
    h.prompt("later");
    assert.equal(calls, 0, prior);
  }
});

test("automatic naming ignores partial model errors and late results after a manual title is cleared", async () => {
  for (const reason of ["error", "aborted", "length", "stop"]) {
    const h = harness();
    h.ctx.modelRegistry.complete = async () => ({ stopReason: reason, content: [{ type: "text", text: "unwanted" }] });
    h.prompt("test");
    if (reason === "stop") {
      h.pi.setSessionName("manual");
      h.pi.setSessionName("");
    }
    await tick();
    assert.equal(h.pi.getSessionName(), undefined, reason);
  }
});

test("a provider ignoring the timeout cannot write a stale title or usage", async (t) => {
  const h = harness();
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => timeout.signal);
  h.ctx.modelRegistry.complete = async () => ({
    provider: "test", model: "m", stopReason: "stop",
    content: [{ type: "text", text: "late" }], usage: usage(20, 1),
  });
  h.prompt("first");
  timeout.abort();
  await tick();
  assert.deepEqual(h.ctx.sessionManager.getEntries(), []);
});

test("a late title reports its routed usage once and never cuts through an emoji sequence", async () => {
  const h = harness();
  const prefix = "字".repeat(23) + "👩‍💻";
  h.ctx.modelRegistry.complete = async () => ({
    provider: "test", model: "router", responseModel: "resolved", stopReason: "stop",
    content: [{ type: "text", text: "\x1b[31m" + prefix + "\x1b[0m多余字符" }], usage: usage(40, 5),
  });
  h.prompt("first");
  h.emit("agent_end");
  await tick();
  h.prompt("later");
  await tick();
  assert.equal(h.pi.getSessionName(), prefix + "…");
  const records = h.ctx.sessionManager.getEntries().filter((entry) => entry.type === "usage");
  assert.deepEqual(records.map((entry) => [entry.provider, entry.model]), [["test", "resolved"]]);
  assert.equal(h.statuses.get("s3"), "输入 40");
  assert.equal(h.statuses.get("s5"), "缓存命中 --");
  assert.equal(h.statuses.get("s6"), "$0.040");
});
