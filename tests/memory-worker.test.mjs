import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { maintainIndex } from "../extensions/project-memory/lib/maintenance.ts";
import { IndexJobs } from "../extensions/project-memory/lib/index-jobs.ts";
import { loadIndex, loadScopeView } from "../extensions/project-memory/lib/indexing.ts";
import { writeText } from "../extensions/project-memory/lib/files.ts";
import { searchMemories } from "../extensions/project-memory/lib/retrieval.ts";
import { databasePath } from "../extensions/project-memory/lib/store.ts";
import { validateSlices } from "../extensions/project-memory/lib/semantic-slices.ts";

const SOURCE = "## 备注 (notes)\n- 安全写入\n  先写临时文件再重命名。\n  缓存根据内容哈希失效。\n";

test("cancelled waiters neither terminate nor bypass the active indexer", async () => {
  const jobs = new IndexJobs();
  const gate = Promise.withResolvers();
  const a = jobs.run("source", {}, () => gate.promise);
  const started = [];
  const start = async () => { started.push("run"); return "done"; };
  for (const maxBatches of [1, Infinity]) {
    const controller = new AbortController();
    const waiting = jobs.run("source", { maxBatches, signal: controller.signal }, start);
    controller.abort();
    await assert.rejects(waiting, { name: "AbortError" });
  }
  const c = jobs.run("source", { force: true }, start);
  assert.deepEqual(started, []);
  gate.resolve("background");
  assert.deepEqual(await Promise.all([a, c]), ["background", "done"]);
  assert.deepEqual(started, ["run"]);
});

test("the worker refreshes the source before retrying truncated output", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- old first\n- deleted second");
  const complete = f.ctx.modelRegistry.complete;
  let first = true;
  f.ctx.modelRegistry.complete = async (...args) => {
    if (!first) return complete(...args);
    first = false;
    await writeText(f.file, "## 备注 (notes)\n- replacement");
    return { stopReason: "length", content: [] };
  };
  const result = await maintainIndex(f.ctx, f.project, { scope: "project", maxBatches: Infinity });
  assert.equal(result.enriched, 1);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].context.messages[0].content, /replacement/);
  assert.doesNotMatch(f.calls[0].context.messages[0].content, /old first|deleted second/);
});

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-worker-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  await mkdir(agent); await mkdir(project);
  process.env.PI_CODING_AGENT_DIR = agent;
  // Explicitly select the service-free mode, even if enabled is inherited from a vector configuration.
  await writeFile(join(agent, "memory-rag.json"), JSON.stringify({ mode: "agent", enabled: true }));
  t.after(async () => {
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.method(globalThis, "fetch", async () => { assert.fail("agent mode must not contact an embedding service"); });
  const file = join(project, ".pi/memory.md");
  await writeText(file, SOURCE);
  const calls = [];
  const ctx = { model: { provider: "fixture", id: "chat" }, modelRegistry: {
    complete: async (model, context, options) => {
      calls.push({ model, context, options });
      const updates = context.messages[0].content.split("\n").map((row) => {
        const [id, section, encoded] = row.split("\t");
        const text = JSON.parse(encoded);
        return { id, section, text, kw: ["安全写入"], summary: "保留原文",
          slices: text.includes("L3:") ? [
            { start: 1, end: 2, kw: ["atomic update", "原子替换"], summary: "临时文件替换" },
            { start: 3, end: 3, kw: ["cache invalidation", "缓存失效"], summary: "内容哈希失效" },
          ] : [{ start: 1, end: 1, kw: ["新增经验"], summary: "新增经验" }] };
      });
      return { content: [{ type: "text", text: JSON.stringify(updates) }] };
    },
  } };
  return { dir, agent, project, file, ctx, calls };
}

test("isolated chat-model worker slices source ranges, enriches recall and persists to SQLite without embeddings", async (t) => {
  const f = await setup(t);
  assert.equal((await searchMemories(f.project, "atomic update")).length, 0);
  const result = await maintainIndex(f.ctx, f.project);
  assert.equal(result.enriched, 1);
  assert.equal(result.pending, 0);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].model, f.ctx.model);
  assert.equal(f.calls[0].context.messages.length, 1);
  assert.match(f.calls[0].context.systemPrompt, /没有工具权限/);
  assert.equal(f.calls[0].context.tools, undefined);
  assert.equal(await readFile(f.file, "utf8"), SOURCE);
  const view = await loadScopeView(f.project, "project");
  assert.equal(view.index.chunks.length, 2);
  assert.equal(view.index.chunks[0].text, "安全写入\n  先写临时文件再重命名。");
  assert.equal(view.index.chunks[1].text, "缓存根据内容哈希失效。");
  assert.equal(view.index.chunks[1].lineStart, 4);
  assert.equal((await searchMemories(f.project, "atomic update"))[0].text, view.index.chunks[0].text);
  const db = new DatabaseSync(databasePath(f.file));
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM chunks").get().n, 2);
    assert.equal(db.prepare("SELECT count(*) AS n FROM embeddings").get().n, 0);
  } finally { db.close(); }
});

test("worker only processes changed base entries and preserves existing semantic plans", async (t) => {
  const f = await setup(t);
  await maintainIndex(f.ctx, f.project);
  await maintainIndex(f.ctx, f.project);
  assert.equal(f.calls.length, 1);
  await writeText(f.file, SOURCE + "- 新增经验\n");
  await maintainIndex(f.ctx, f.project);
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].context.messages[0].content.split("\n").length, 1);
  const index = await loadIndex(f.file);
  assert.equal(Object.keys(index.slicePlans).length, 2);
  assert.equal(index.chunks.length, 3);
});

test("concurrent background and manual maintenance share one worker request", async (t) => {
  const f = await setup(t);
  const complete = f.ctx.modelRegistry.complete;
  let finish;
  const started = new Promise((resolve) => {
    f.ctx.modelRegistry.complete = (...args) => new Promise((done) => { finish = async () => done(await complete(...args)); resolve(); });
  });
  const first = maintainIndex(f.ctx, f.project);
  await started;
  const second = maintainIndex(f.ctx, f.project);
  await new Promise((resolve) => setImmediate(resolve));
  await finish();
  await Promise.all([first, second]);
  assert.equal(f.calls.length, 1);
});

test("unsafe worker slicing falls back to a whole entry and cannot drop source facts", async (t) => {
  const f = await setup(t);
  f.ctx.modelRegistry.complete = async (_model, context) => ({ content: [{ type: "text", text: JSON.stringify([
    { id: context.messages[0].content.split("\t")[0], kw: ["atomic update"], summary: "fallback", slices: [{ start: 1, end: 1, kw: ["partial"] }] },
  ]) }] });
  await maintainIndex(f.ctx, f.project);
  const view = await loadScopeView(f.project, "project");
  assert.equal(view.index.chunks.length, 1);
  assert.match(view.index.chunks[0].text, /缓存根据内容哈希失效/);
});

test("slice validation rejects gaps, overlaps, out-of-range references and code-block splits", () => {
  const text = "decision\n```ts\nconst x = 1;\n```\nreason";
  for (const bad of [
    [{ start: 2, end: 5 }],
    [{ start: 1, end: 3 }, { start: 3, end: 5 }],
    [{ start: 1, end: 6 }],
    [{ start: 1, end: 2 }, { start: 3, end: 5 }],
  ]) assert.equal(validateSlices(text, bad), undefined);
  assert.equal(validateSlices(text, [{ start: 1, end: 4 }, { start: 5, end: 5 }]).length, 2);
});

test("a worker response cannot restore a deleted memory", async (t) => {
  const f = await setup(t);
  const complete = f.ctx.modelRegistry.complete;
  let finish;
  const started = new Promise((resolve) => {
    f.ctx.modelRegistry.complete = (...args) => new Promise((done) => { finish = async () => done(await complete(...args)); resolve(); });
  });
  const work = maintainIndex(f.ctx, f.project);
  await started;
  await writeText(f.file, "");
  await finish();
  await work;
  assert.equal(await loadIndex(f.file), null);
  assert.equal((await searchMemories(f.project, "atomic update")).length, 0);
});

test("worker failure leaves base chunks searchable and a later call can retry", async (t) => {
  const f = await setup(t);
  const complete = f.ctx.modelRegistry.complete;
  f.ctx.modelRegistry.complete = async () => { throw new Error("offline"); };
  const failed = await maintainIndex(f.ctx, f.project);
  assert.equal(failed.pending, 1);
  assert.match(failed.error, /子任务失败/);
  assert.ok((await searchMemories(f.project, "安全写入")).length > 0);
  f.ctx.modelRegistry.complete = complete;
  assert.equal((await maintainIndex(f.ctx, f.project)).enriched, 1);
});

test("cancelling a worker discards a late response even if the provider ignores cancellation", async (t) => {
  const f = await setup(t);
  const complete = f.ctx.modelRegistry.complete;
  const controller = new AbortController();
  let finish;
  const started = new Promise((resolve) => {
    f.ctx.modelRegistry.complete = (...args) => new Promise((done) => { finish = async () => done(await complete(...args)); resolve(); });
  });
  const work = maintainIndex(f.ctx, f.project, { signal: controller.signal });
  await started;
  controller.abort();
  await finish();
  assert.match((await work).error, /已取消/);
  const view = await loadScopeView(f.project, "project");
  assert.equal(view.index.chunks.length, 1);
  assert.equal(Object.keys(view.index.slicePlans).length, 0);
});

test("the Pi command runs default agent indexing without endpoint or embedding credentials", async (t) => {
  const f = await setup(t);
  const { loadExtensions } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([fileURLToPath(new URL("../extensions/project-memory/index.ts", import.meta.url))], f.project);
  assert.deepEqual(loaded.errors, []);
  const command = loaded.extensions[0].commands.get("memory");
  const notices = [];
  const ctx = { ...f.ctx, cwd: f.project, ui: { notify: (text) => notices.push(text) } };
  await command.handler("rag index", ctx);
  assert.equal(f.calls.length, 1);
  await command.handler("rag", ctx);
  assert.ok(notices.some((text) => text.includes("无需 embedding 服务")));
  assert.ok(notices.some((text) => text.includes("1 个基础条目已由子任务整理")));
  assert.equal((await loadScopeView(f.project, "project")).index.chunks.length, 2);
  const tool = loaded.extensions[0].tools.get("project_memory").definition;
  assert.equal(tool.parameters.properties.page.minimum, 1);
  assert.equal(tool.parameters.properties.revision.type, "string");
  const searched = await tool.execute("search-1", { operation: "search", query: "atomic update", page: 1 },
    undefined, undefined, ctx);
  assert.equal(searched.details.total, 1);
  await command.handler("search atomic update", ctx);
  assert.equal(notices.at(-1), searched.content[0].text);
  await command.handler("explain atomic update", ctx);
  assert.match(notices.at(-1), /关键词/);
  await command.handler("doctor", ctx);
  assert.match(notices.at(-1), /未发现异常/);
  await command.handler("stats", ctx);
  assert.match(notices.at(-1), /手动命中 2\/2/);
  assert.equal(f.calls.length, 1);
});

test("a provider ignoring cancellation cannot hold a source's next worker hostage", async (t) => {
  const f = await setup(t);
  const controller = new AbortController();
  const complete = f.ctx.modelRegistry.complete;
  let release;
  const started = new Promise((resolve) => {
    f.ctx.modelRegistry.complete = () => new Promise((done) => { release = done; resolve(); });
  });
  const work = maintainIndex(f.ctx, f.project, { scope: "project", signal: controller.signal });
  await started;
  controller.abort();
  let timeout;
  try {
    const result = await Promise.race([work, new Promise((resolve) => { timeout = setTimeout(resolve, 1000); })]);
    assert.match(result?.error ?? "", /已取消/);
    f.ctx.modelRegistry.complete = complete;
    const next = await maintainIndex(f.ctx, f.project, { scope: "project" });
    assert.equal(next.enriched, 1);
  } finally {
    clearTimeout(timeout);
    release({ content: [{ type: "text", text: "invalid late response" }] });
  }
  assert.equal((await loadScopeView(f.project, "project")).index.chunks.length, 2);
});

test("a real provider length stop halves the batch and retries without losing entries", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n" + Array.from({ length: 20 }, (_, i) => `- 实际条目 ${i}`).join("\n"));
  const complete = f.ctx.modelRegistry.complete;
  const sizes = [];
  f.ctx.modelRegistry.complete = async (...args) => {
    const size = args[1].messages[0].content.split("\n").length;
    sizes.push(size);
    if (size > 8) return { stopReason: "length", content: [{ type: "text", text: '[{"id":"truncated' }] };
    return complete(...args);
  };
  const result = await maintainIndex(f.ctx, f.project, { maxBatches: Number.POSITIVE_INFINITY });
  assert.equal(result.enriched, 20);
  assert.equal(result.pending, 0);
  assert.deepEqual(sizes, [16, 8, 8, 4]);
  assert.equal((await loadIndex(f.file)).chunks.length, 20);
});

test("one malformed JSON object does not discard valid siblings and only missing entries retry", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n" + Array.from({ length: 20 }, (_, i) => `- 实际条目 ${i}`).join("\n"));
  const sizes = [];
  f.ctx.modelRegistry.complete = async (_model, context) => {
    const ids = context.messages[0].content.split("\n").map((row) => row.split("\t")[0]);
    sizes.push(ids.length);
    const records = ids.map((id) => JSON.stringify({ id, kw: ["实际条目"], summary: "事实索引" }));
    if (sizes.length === 1) records[3] = records[3].replace(',"summary"', '"summary"');
    return { stopReason: "stop", content: [{ type: "text", text: `[${records.join(",")}]` }] };
  };
  const result = await maintainIndex(f.ctx, f.project, { maxBatches: Number.POSITIVE_INFINITY });
  assert.equal(result.enriched, 20);
  assert.equal(result.pending, 0);
  assert.deepEqual(sizes, [16, 5]);
});
