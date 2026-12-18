import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, writeFile, rm, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { extractChunks } from "../extensions/project-memory/lib/chunker.ts";
import { parseMemory } from "../extensions/project-memory/lib/document.ts";
import { buildIndex, loadScopeView, loadIndex } from "../extensions/project-memory/lib/indexing.ts";
import { writeText } from "../extensions/project-memory/lib/files.ts";
import { syncSource, readVectors, saveVectors, sourceId, databasePath } from "../extensions/project-memory/lib/store.ts";
import { loadRagConfig, modelKey, embedTexts } from "../extensions/project-memory/lib/embedding.ts";
import { indexVectors } from "../extensions/project-memory/lib/vector-indexer.ts";
import { searchMemories, retrieveMemories, fuseRanks } from "../extensions/project-memory/lib/retrieval.ts";

async function setup(t, enabled = true) {
  const dir = await mkdtemp(join(tmpdir(), "pi-rag-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agent = join(dir, "agent");
  const project = join(dir, "project");
  await mkdir(agent); await mkdir(project);
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  const config = { enabled, endpoint: `http://localhost/${basename(dir)}/v1/embeddings`, model: "fixture", dimensions: 3, queryTimeoutMs: 100 };
  await writeFile(join(agent, "memory-rag.json"), JSON.stringify(config));
  return { dir, project, agent, config, file: join(project, ".pi/memory.md") };
}

function mockEmbedding(t, calls = []) {
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    const payload = JSON.parse(options.body);
    calls.push(payload);
    return Response.json({ data: payload.input.map((text, index) => ({ index,
      embedding: /幂等|repeated submissions/.test(text) ? [1, 0, 0] : [0, 1, 0] })).reverse() });
  });
}

test("structured chunks preserve continuations, nested bullets, code fences and source lines", () => {
  const md = "# Memory\n\n## 决策 (decisions)\n- 幂等处理\n  说明：重复请求复用结果\n  - 原因：避免重复提交\n\n  ```ts\n## not a heading\n  const key = 'stable';\n  ```\n- 第二条决策\n";
  const sections = parseMemory(md).sections;
  assert.equal(sections.length, 1);
  const chunks = extractChunks(md);
  assert.equal(chunks.length, 2);
  assert.match(chunks[0].text, /说明.*\n.*原因/);
  assert.match(chunks[0].text, /## not a heading/);
  assert.equal(chunks[0].lineStart, 4);
  assert.equal(chunks[0].lineEnd, 11);
  assert.equal(chunks[1].lineStart, 12);
  assert.equal(extractChunks("\n\n独立记忆段落\n")[0].lineStart, 3);
});

test("long memories split with a shared parent and keep fenced code atomic", () => {
  const chunks = extractChunks("## 备注 (notes)\n- 长条目\n" + ("  解释文字".repeat(90) + "\n").repeat(5) + "  ```ts\n" + "x".repeat(2000) + "\n  ```\n");
  assert.ok(chunks.length > 1);
  assert.equal(new Set(chunks.map((c) => c.parentId)).size, 1);
  const code = chunks.find((c) => c.text.includes("```"));
  assert.equal(code.text.match(/```/g).length, 2);
});

test("SQLite synchronizes snapshots incrementally and cascades deleted vectors", async (t) => {
  const f = await setup(t);
  const a = buildIndex("project", f.file, "## 备注 (notes)\n- 幂等处理", null);
  syncSource(a);
  saveVectors(a, "model", [{ id: a.chunks[0].id, vector: [1, 0, 0] }]);
  const b = buildIndex("project", f.file, "## 备注 (notes)\n- 新增条目\n- 幂等处理", a);
  syncSource(b);
  assert.equal(readVectors(b, "model").size, 1);
  const empty = buildIndex("project", f.file, "", b);
  syncSource(empty);
  saveVectors(a, "model", [{ id: a.chunks[0].id, vector: [1, 0, 0] }]);
  assert.equal(readVectors(empty, "model").size, 0);
  const db = new DatabaseSync(databasePath(f.file));
  try { assert.equal(db.prepare("SELECT count(*) AS n FROM chunks").get().n, 0); }
  finally { db.close(); }
});

test("same-named projects have isolated source IDs and vector stores", async (t) => {
  const f = await setup(t);
  const first = join(f.dir, "a/repo/.pi/memory.md");
  const second = join(f.dir, "b/repo/.pi/memory.md");
  assert.notEqual(sourceId(first), sourceId(second));
  const a = buildIndex("project", first, "## 备注 (notes)\n- 相同条目", null);
  const b = buildIndex("project", second, "## 备注 (notes)\n- 相同条目", null);
  syncSource(a); syncSource(b);
  saveVectors(a, "model", [{ id: a.chunks[0].id, vector: [1, 0, 0] }]);
  assert.equal(readVectors(b, "model").size, 0);
});

test("v3 keyword indexes migrate by content while chunk IDs become SHA-256", async (t) => {
  const f = await setup(t);
  await mkdir(join(f.project, ".pi"));
  await writeFile(join(f.project, ".pi/memory.index.json"), JSON.stringify({ version: 3, chunks: [
    { id: "old-fnv", section: "notes", text: "幂等处理", kw: ["idempotency"], summary: "旧摘要", enriched: true },
  ] }));
  const old = await loadIndex(f.file);
  const next = buildIndex("project", f.file, "## 备注 (notes)\n- 幂等处理", old);
  assert.match(next.chunks[0].id, /^[a-f0-9]{64}$/);
  assert.deepEqual(next.chunks[0].kw, ["idempotency"]);
});

test("vector indexing batches only changed chunks and invalidates models independently", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理\n- 其它技术");
  const calls = []; mockEmbedding(t, calls);
  assert.equal((await indexVectors(f.project)).indexed, 2);
  assert.equal((await indexVectors(f.project)).indexed, 0);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理\n- 其它技术\n- 新的经验");
  assert.equal((await indexVectors(f.project)).indexed, 1);
  assert.deepEqual(calls.map((c) => c.input.length), [2, 1]);
  f.config.model = "fixture-v2";
  await writeFile(join(f.agent, "memory-rag.json"), JSON.stringify(f.config));
  assert.equal((await indexVectors(f.project)).indexed, 3);
});

test("hybrid retrieval recalls a paraphrase that BM25 misses and respects scopes", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 决策 (decisions)\n- 幂等处理\n- 错误码 ERR_DUPLICATE_REQUEST");
  await writeText(join(f.agent, "memory.md"), "## 备注 (notes)\n- 全局约定");
  mockEmbedding(t);
  assert.equal((await searchMemories(f.project, "prevent repeated submissions")).length, 0);
  await indexVectors(f.project);
  const hits = await searchMemories(f.project, "prevent repeated submissions");
  assert.equal(hits[0].text, "幂等处理");
  assert.equal(hits[0].sourcePath, f.file);
  assert.equal((await searchMemories(f.project, "prevent repeated submissions", ["global"])).length, 0);
  const exact = await searchMemories(f.project, "ERR_DUPLICATE_REQUEST", ["project"]);
  assert.ok(exact.some((hit) => hit.text.includes("ERR_DUPLICATE_REQUEST")));
  const injected = await retrieveMemories(f.project, "prevent repeated submissions");
  assert.match(injected.block, /来源：/);
  assert.ok(injected.block.length <= 2200);
});

test("offline embedding queries time out and preserve lexical search", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理");
  mockEmbedding(t);
  await indexVectors(f.project);
  // Keep the event loop alive while AbortSignal.timeout fires in an otherwise mocked request.
  const timer = setInterval(() => {}, 1000); t.after(() => clearInterval(timer));
  t.mock.restoreAll();
  t.mock.method(globalThis, "fetch", (_url, options) => new Promise((_resolve, reject) => {
    options.signal.addEventListener("abort", () => reject(options.signal.reason), { once: true });
  }));
  const start = performance.now();
  const hits = await searchMemories(f.project, "幂等处理");
  assert.equal(hits[0].text, "幂等处理");
  assert.ok(performance.now() - start < 1500);
});

test("malformed embedding responses reject duplicates, invalid numbers and wrong dimensions", async (t) => {
  await setup(t);
  const config = await loadRagConfig();
  let data;
  t.mock.method(globalThis, "fetch", async () => Response.json({ data }));
  for (const invalid of [
    [{ index: 0, embedding: [1, 0] }],
    [{ index: 0, embedding: [0, 0, 0] }],
    [{ index: 0, embedding: [1, null, 0] }],
  ]) {
    data = invalid;
    await assert.rejects(embedTexts(config, ["a"]));
  }
  data = [
    { index: 0, embedding: [1, 0, 0] }, { index: 0, embedding: [1, 0, 0] },
  ];
  await assert.rejects(embedTexts(config, ["a", "b"]));
});

test("deleting memory during an embedding request cannot resurrect its vectors", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理");
  let finish;
  const started = new Promise((resolve) => {
    t.mock.method(globalThis, "fetch", () => new Promise((done) => { finish = done; resolve(); }));
  });
  const work = indexVectors(f.project);
  await started;
  await writeText(f.file, "");
  finish(Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  await work;
  const empty = buildIndex("project", f.file, "", null);
  assert.equal(readVectors(empty, modelKey(await loadRagConfig())).size, 0);
  assert.equal((await searchMemories(f.project, "幂等处理")).length, 0);
  await assert.rejects(access(databasePath(f.file)), { code: "ENOENT" });
});

test("external edits are visible immediately and a corrupt SQLite cache does not block BM25", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 旧技术");
  await loadScopeView(f.project, "project");
  await writeFile(f.file, "## 备注 (notes)\n- 新技术");
  await writeFile(databasePath(f.file), "not a database");
  assert.equal((await searchMemories(f.project, "新技术"))[0].text, "新技术");
  assert.equal((await searchMemories(f.project, "旧技术")).some((c) => c.text === "旧技术"), false);
});

test("a deleted entry queued behind a slow vector batch is never sent", async (t) => {
  const f = await setup(t);
  const kept = "## 备注 (notes)\n" + Array.from({ length: 32 }, (_, i) => "- kept " + i).join("\n");
  await writeText(f.file, kept + "\n- delete before send");
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const { input } = JSON.parse(body);
    calls.push(...input);
    await writeText(f.file, kept + "\n- added during request");
    return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) });
  });
  const result = await indexVectors(f.project, { maxBatches: Infinity });
  assert.deepEqual(result, { indexed: 32, pending: 1 });
  assert.equal(calls.length, 32);
  assert.doesNotMatch(calls.join(" "), /delete|added during/);
});

test("switching to offline mode while a request is in flight stops remaining remote batches", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n" + Array.from({ length: 34 }, (_, i) => "- kept " + i).join("\n"));
  const request = t.mock.method(globalThis, "fetch", async (_, { body }) => {
    const { input } = JSON.parse(body);
    await writeFile(join(f.agent, "memory-rag.json"), JSON.stringify({ mode: "local", enabled: true }));
    return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0, 0] })) });
  });
  await assert.rejects(indexVectors(f.project, { maxBatches: Infinity }), /配置已改变/);
  assert.equal(request.mock.callCount(), 1);
});

test("disabled embeddings make no network requests and generic prompts use a bounded overview", async (t) => {
  const f = await setup(t, false);
  await writeText(f.file, "## 当前任务 (progress)\n" + Array.from({ length: 40 }, (_, i) => `- 当前任务 ${i}`).join("\n"));
  t.mock.method(globalThis, "fetch", async () => { assert.fail("disabled embeddings must not call the network"); });
  await indexVectors(f.project);
  const result = await retrieveMemories(f.project, "继续");
  assert.ok(result.hits.length > 0 && result.hits.length <= 2);
  assert.ok(result.block.length <= 2200);
});

test("RRF rewards shared candidates without depending on score scales", () => {
  const a = { id: "a", sourcePath: "a", score: 10000 };
  const b = { id: "b", sourcePath: "b", score: 1 };
  const c = { id: "c", sourcePath: "c", score: 0.9 };
  assert.equal(fuseRanks([[a, b], [c, b]])[0].id, "b");
});

test("embedding client interoperates with a real HTTP endpoint using environment credentials", async (t) => {
  const f = await setup(t);
  const envName = "PI_MEMORY_TEST_KEY";
  const old = process.env[envName];
  process.env[envName] = "fixture-only-key";
  t.after(() => { if (old === undefined) delete process.env[envName]; else process.env[envName] = old; });
  let observed;
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    observed = { auth: request.headers.authorization, method: request.method, body: JSON.parse(text) };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ data: [{ index: 0, embedding: [2, 0, 0] }] }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.close(resolve); server.closeAllConnections(); }));
  f.config.endpoint = `http://127.0.0.1:${server.address().port}/v1/embeddings`;
  f.config.apiKeyEnv = envName;
  await writeFile(join(f.agent, "memory-rag.json"), JSON.stringify(f.config));
  const vector = await embedTexts(await loadRagConfig(), ["hello"]);
  assert.deepEqual(vector, [[1, 0, 0]]);
  assert.equal(observed.auth, "Bearer fixture-only-key");
  assert.equal(observed.method, "POST");
  assert.equal(observed.body.dimensions, 3);
});

test("a clear during query embedding removes both dense and lexical candidates", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理");
  mockEmbedding(t);
  await indexVectors(f.project);
  t.mock.restoreAll();
  let finish;
  const started = new Promise((resolve) => {
    t.mock.method(globalThis, "fetch", () => new Promise((done) => { finish = done; resolve(); }));
  });
  const search = searchMemories(f.project, "幂等处理");
  await started;
  await writeText(f.file, "");
  finish(Response.json({ data: [{ index: 0, embedding: [1, 0, 0] }] }));
  assert.deepEqual(await search, []);
});

test("embedding failure after a rewrite falls back to the new source, never to stale text", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理 old");
  mockEmbedding(t);
  await indexVectors(f.project);
  t.mock.restoreAll();
  let fail;
  const started = new Promise((resolve) => {
    t.mock.method(globalThis, "fetch", () => new Promise((_, reject) => { fail = reject; resolve(); }));
  });
  const search = searchMemories(f.project, "幂等处理");
  await started;
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理 latest");
  fail(new Error("offline"));
  assert.deepEqual((await search).map((h) => h.text), ["幂等处理 latest"]);
});

test("Pi's actual extension loader registers the modular plugin and rebuilds a corrupt cache", async (t) => {
  const f = await setup(t);
  await writeText(f.file, "## 备注 (notes)\n- 幂等处理");
  await writeFile(databasePath(f.file), "corrupt cache");
  mockEmbedding(t);
  const { loadExtensions } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([fileURLToPath(new URL("../extensions/project-memory/index.ts", import.meta.url))], f.project);
  assert.deepEqual(loaded.errors, []);
  assert.equal(loaded.extensions.length, 1);
  const extension = loaded.extensions[0];
  assert.ok(extension.tools.has("project_memory"));
  const notices = [];
  const ctx = { cwd: f.project, ui: { notify: (text) => notices.push(text) } };
  await extension.commands.get("memory").handler("rag rebuild", ctx);
  const view = await loadScopeView(f.project, "project");
  assert.equal(readVectors(view.index, modelKey(await loadRagConfig())).size, 1);
  await extension.commands.get("memory").handler("rag", ctx);
  assert.ok(notices.some((text) => text.includes("1 个当前模型向量")));
});
