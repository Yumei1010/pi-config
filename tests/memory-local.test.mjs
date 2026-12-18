import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { fixture } from "./memory-fixture.mjs";
import { loadRagConfig, modelKey, embedTexts, embedQuery, closeEmbeddings } from "../extensions/project-memory/lib/embedding.ts";
import { manifest, LOCAL_BATCH_SIZE } from "../extensions/project-memory/lib/local-encoder.ts";
import { indexVectors } from "../extensions/project-memory/lib/vector-indexer.ts";
import { maintainIndex } from "../extensions/project-memory/lib/maintenance.ts";
import { retrieveMemories, searchMemories } from "../extensions/project-memory/lib/retrieval.ts";
import { fuseLocalRanks } from "../extensions/project-memory/lib/ranking.ts";

const vector = (axis = 0) => Array.from({ length: manifest.dimensions }, (_, i) => i === axis ? 3 : 0);

async function localFixture(t, processRequest) {
  const f = await fixture(t);
  const modelDir = join(f.dir, "test model");
  const config = { enabled: true, mode: "local", modelDir };
  const save = (overrides = {}) => f.write(JSON.stringify({ ...config, ...overrides }), join(f.agent, "memory-rag.json"));
  await save();
  const calls = [], children = [];
  const fetch = t.mock.method(globalThis, "fetch", () => { throw new Error("network disabled"); });
  t.mock.method(childProcess, "spawn", (command, args, options) => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(), stdout: new PassThrough(), command, args, options, killed: false,
      kill() { this.killed = true; this.stdout.end(); },
    });
    children.push(child);
    child.stdin.on("data", (packet) => {
      const request = JSON.parse(packet.toString());
      calls.push(request.texts);
      const reply = (result) => child.stdout.write(JSON.stringify({ id: request.id, ...result }) + "\n");
      processRequest?.(request.texts, reply, child);
    });
    return child;
  });
  t.after(() => { closeEmbeddings(); assert.equal(fetch.mock.callCount(), 0); });
  return { ...f, save, modelDir, calls, children };
}

test("local mode uses one isolated process, only changed passages, and a cached query", async (t) => {
  const f = await localFixture(t, (texts, reply) => reply({ vectors: texts.map((s) => vector(s === "排队执行" || s === "queued work" ? 0 : 1)) }));
  await f.save({ endpoint: "https://offline.invalid", apiKeyEnv: "UNSET", model: "ignore", dimensions: 4 });
  const config = await loadRagConfig();
  assert.equal(config.model, manifest.model);
  assert.equal(config.dimensions, 768);
  const entries = ["排队执行", ...Array.from({ length: 10 }, (_, i) => "普通条目 " + i)];
  const md = "## 备注 (notes)\n" + entries.map((s) => "- " + s).join("\n");
  await f.write(md);
  assert.deepEqual(await indexVectors(f.project), { indexed: 11, pending: 0 });
  assert.equal((await indexVectors(f.project)).indexed, 0);
  assert.equal(f.calls[0].length, LOCAL_BATCH_SIZE);
  assert.deepEqual(f.calls.flat(), entries);
  await f.write(md + "\n- 新条目\n");
  assert.equal((await indexVectors(f.project)).indexed, 1);
  assert.deepEqual(f.calls.at(-1), ["新条目"]);
  const result = await retrieveMemories(f.project, "queued work?");
  assert.equal(result.semantic.state, "used");
  assert.deepEqual(result.hits.map((h) => h.text), ["排队执行"]);
  assert.match(await f.cmd("explain queued work"), /本地向量.*已参与检索/);
  assert.deepEqual(f.calls.at(-1), ["queued work"]);
  assert.equal((await searchMemories(f.project, "ERR_MISSING")).length, 0);
  await f.ask("继续");
  assert.equal(f.calls.length, 4);
  assert.equal(f.children.length, 1);
  const child = f.children[0];
  assert.equal(child.options.shell, false);
  assert.equal(child.options.windowsHide, true);
  assert.deepEqual(child.args.slice(0, 2), ["-I", "-B"]);
  assert.equal(child.args.at(-1), f.modelDir);
  assert.doesNotMatch(child.args.join(" "), /queued work|排队执行/);
  assert.equal(child.options.env.PI_CODING_AGENT_DIR, undefined);
  assert.equal(child.options.env.PYTHONPATH, undefined);
  await f.emit("session_shutdown");
  assert.equal(child.killed, true);
});

test("local config rejects project-relative executables and never switches to a chat worker on failure", async (t) => {
  const f = await localFixture(t, (_, reply) => reply({ error: "assets" }));
  await f.write("## 备注 (notes)\n- 本机保密内容");
  const complete = t.mock.fn(() => { throw new Error("should not run"); });
  const ctx = { model: { id: "chat" }, modelRegistry: { complete } };
  for (const bad of [{ modelDir: "./weights" }, { pythonPath: "python-local" }, { enabled: false }, { minSimilarity: 2 }]) {
    await f.save(bad);
    assert.ok((await maintainIndex(ctx, f.project)).error);
  }
  assert.equal(f.children.length, 0);
  await f.save();
  assert.match(await f.cmd("doctor"), /本地模型文件缺失/);
  assert.match(await f.cmd("rag"), /本地 CPU/);
  assert.match(await f.cmd("rag rebuild"), /模型文件缺失/);
  assert.equal(f.children.length, 0);
  const result = await maintainIndex(ctx, f.project);
  assert.match(result.error, /校验失败/);
  assert.doesNotMatch(result.error, /保密/);
  assert.equal((await retrieveMemories(f.project, "保密")).hits.length, 1);
  assert.equal(complete.mock.callCount(), 0);
});

test("local request ids isolate cancellations and late replies, and shutdown rejects pending work", async (t) => {
  const callbacks = [];
  const f = await localFixture(t, (_, reply) => callbacks.push(reply));
  const config = await loadRagConfig();
  const abort = new AbortController();
  const one = embedTexts(config, ["one"], abort.signal);
  const two = embedTexts(config, ["two"]);
  abort.abort();
  await assert.rejects(one, { name: "AbortError" });
  callbacks[0]({ vectors: [vector(0)] });
  callbacks[1]({ vectors: [vector(1)] });
  assert.equal((await two)[0][1], 1);
  const abandoned = embedTexts(config, ["third"]);
  await f.emit("session_shutdown");
  await assert.rejects(abandoned, /停止/);
  assert.equal(f.children.length, 1);
  assert.equal(f.children[0].killed, true);
});

test("a full local scan queued behind the startup batch finishes the backlog exactly once", async (t) => {
  const gate = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = await localFixture(t, async (texts, reply) => {
    started.resolve();
    await gate.promise;
    reply({ vectors: texts.map(() => vector()) });
  });
  const entries = Array.from({ length: 39 }, (_, i) => "queued content " + i);
  await f.write("## 备注 (notes)\n" + entries.map((s) => "- " + s).join("\n"));
  const config = await loadRagConfig();
  const startup = indexVectors(f.project, { scopes: ["project"] }, config);
  await started.promise;
  const full = indexVectors(f.project, { scopes: ["project"], maxBatches: Infinity }, config);
  gate.resolve();
  assert.deepEqual(await startup, { indexed: 32, pending: 7 });
  assert.deepEqual(await full, { indexed: 7, pending: 0 });
  assert.deepEqual(f.calls.flat(), entries);
});

test("an unsupported single bigram is a manual hint, while a precise query remains usable", async (t) => {
  const f = await localFixture(t, (texts, reply) => {
    reply({ vectors: texts.map((s) => vector(s.includes("主题") ? 0 : 1)) });
  });
  await f.write("## 备注 (notes)\n- 用户头像限制\n");
  await indexVectors(f.project);
  assert.match(await f.cmd("explain 用户如何选择主题？"), /低于自动检索阈值/);
  await f.write("## 备注 (notes)\n- 用户头像限制\n- 缓存目录位置\n- 日志留存时间\n");
  await indexVectors(f.project);
  assert.match(await f.cmd("explain 用户如何选择主题？"), /仅命中一个中文双字词/);
  assert.equal(await f.ask("用户如何选择主题？"), undefined);
  assert.match(await f.cmd("search 用户如何选择主题？"), /头像/);
  assert.match(await f.ask("用户"), /头像/);
});

test("corrupt responses fail closed and changed local paths can retry without invalidating SQLite", async (t) => {
  const replies = [{ vectors: [[1]] }, { vectors: [] }, { vectors: [vector()] }];
  const f = await localFixture(t, (_, reply) => reply(replies.shift()));
  const config = await loadRagConfig();
  await assert.rejects(embedTexts(config, ["private"]), /维度/);
  await assert.rejects(embedQuery(config, "private"), /无效数据/);
  await assert.rejects(embedQuery(config, "private"), /暂不可用/);
  await f.save({ modelDir: join(f.dir, "other") });
  const other = await loadRagConfig();
  assert.equal(modelKey(config), modelKey(other));
  assert.equal((await embedQuery(other, "private"))[0], 1);
  assert.equal(f.calls.length, 3);
  assert.equal(f.children.length, 2);
});

test("identical concurrent queries share one call and session cancellation leaves no cooldown", async (t) => {
  const callbacks = [];
  const f = await localFixture(t, (_, reply) => callbacks.push(reply));
  const config = await loadRagConfig();
  const abandoned = embedQuery(config, "question?");
  const shared = embedQuery(config, "question");
  assert.equal(callbacks.length, 1);
  const checks = Promise.all([abandoned, shared].map((task) => assert.rejects(task, { name: "AbortError" })));
  await f.emit("session_shutdown");
  await checks;
  const retry = embedQuery(config, "question");
  assert.equal(callbacks.length, 2);
  callbacks.at(-1)({ vectors: [vector()] });
  assert.equal((await retry)[0], 1);
});

test("a failed query hands off to the latest source and exposes the degradation in explain", async (t) => {
  let fail;
  const f = await localFixture(t, (texts, reply, child) => {
    if (texts[0] === "broken") {
      fail = () => child.emit("error", new Error("do not expose input"));
    } else reply({ vectors: texts.map(() => vector()) });
  });
  await f.write("## 备注 (notes)\n- broken previous");
  await indexVectors(f.project);
  const result = retrieveMemories(f.project, "broken");
  await t.waitFor(() => assert.ok(fail));
  await f.write("## 备注 (notes)\n- broken latest");
  fail();
  const value = await result;
  assert.equal(value.semantic.state, "failed");
  assert.deepEqual(value.hits.map((h) => h.text), ["broken latest"]);
  await indexVectors(f.project);
  assert.match(await f.cmd("explain broken"), /推理失败或超时/);
  assert.match(await f.ask("broken"), /latest/);
  assert.match(await f.cmd("stats"), /故障回退 1 次/);
});

test("local RRF protects strong lexical leads but leaves ambiguous words open to semantic evidence", () => {
  const a = { id: "a", sourcePath: "a", score: 10, evidence: { fields: ["原文"], tokens: ["aa", "bb"], bm25: 10 } };
  const b = { id: "b", sourcePath: "b", score: 4, evidence: { fields: ["摘要"], tokens: ["aa"], bm25: 4 } };
  const dense = [{ ...b, evidence: { fields: ["向量"], tokens: [], similarity: 0.98 } }];
  assert.equal(fuseLocalRanks([a, b], dense)[0].evidence.preferred, true);
  const weak = { ...a, score: 5 };
  assert.equal(fuseLocalRanks([weak, b], dense)[0].id, "b");
  const precise = { ...weak, evidence: { ...weak.evidence, exact: true } };
  const result = fuseLocalRanks([precise, b], dense);
  assert.deepEqual(result.map((h) => h.id), ["a", "b"]);
  assert.equal(result[1].evidence.similarity, 0.98);
  assert.ok(result[0].score > result[1].score);
});

test("unconfirmed semantic guesses stay searchable and inactive entries cannot validate them", async (t) => {
  const f = await localFixture(t, (texts, reply) => {
    const vectors = texts.map((value) => {
      const cosine = value === "weak" ? 0.37 : value === "strong" ? 0.49 : 1;
      return [cosine, Math.sqrt(1 - cosine ** 2), ...Array(manifest.dimensions - 2).fill(0)];
    });
    reply({ vectors });
  });
  await f.write("## 备注 (notes)\n- strong\n- weak\n");
  await indexVectors(f.project);
  const matches = await searchMemories(f.project, "semantic");
  assert.deepEqual(matches.map((h) => h.text), ["strong", "weak"]);
  const turn = await retrieveMemories(f.project, "semantic");
  assert.deepEqual(turn.hits.map((h) => h.text), ["strong"]);
  assert.match(await f.cmd("explain semantic"), /保留给手动搜索/);
  await f.cmd("archive " + matches[0].parentId.slice(0, 12));
  assert.equal((await retrieveMemories(f.project, "semantic")).block, "");
  assert.equal((await searchMemories(f.project, "semantic")).length, 2);
});
