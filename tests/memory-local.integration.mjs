// Optional real CPU integration. npm test uses deterministic in-memory workers and needs no Python.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { loadExtensions } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { defaultModelDir, localAssetsPresent, manifest } from "../extensions/project-memory/lib/local-encoder.ts";
import { closeEmbeddings, embedTexts, loadRagConfig } from "../extensions/project-memory/lib/embedding.ts";
import { indexVectors } from "../extensions/project-memory/lib/vector-indexer.ts";
import { fixture } from "./memory-fixture.mjs";

const modelDir = resolve(process.env.PI_MEMORY_TEST_MODEL_DIR ?? defaultModelDir());
const config = { mode: "local", enabled: true, modelDir, pythonPath: process.env.PI_MEMORY_TEST_PYTHON };
const query = "How many worker threads can run at the same time?";
const memory = "## 备注 (notes)\n- 并发上限为三个工作线程。\n- 界面字体使用本机字体缓存。\n- 库存扣减和订单写入在同一事务中完成。\n";

test("Pi extension loader, real local CPU, SQLite reuse and multilingual tool search", async (t) => {
  const f = await fixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("network forbidden"); });
  await f.write(JSON.stringify(config), join(f.agent, "memory-rag.json"));
  await f.write(memory);
  const path = fileURLToPath(new URL("../extensions/project-memory/index.ts", import.meta.url));
  const loaded = await loadExtensions([path], f.project);
  assert.deepEqual(loaded.errors, []);
  const ext = loaded.extensions[0];
  const cmd = async (s) => {
    await ext.commands.get("memory").handler(s, f.ctx);
    return f.notices.at(-1);
  };
  try {
    await cmd("rag index");
    assert.match(await cmd("rag"), /3 个当前模型向量/);
    assert.match(await cmd("explain " + query), /本地向量.*已参与检索/);
    const tool = ext.tools.get("project_memory").definition;
    const result = await tool.execute("local", { operation: "search", query }, undefined, undefined, f.ctx);
    assert.match(result.content[0].text, /工作线程/);
    assert.deepEqual(await indexVectors(f.project), { indexed: 0, pending: 0 });
    assert.equal(await f.read(), memory);
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    for (const shutdown of ext.handlers.get("session_shutdown") ?? []) await shutdown({ type: "session_shutdown" }, f.ctx);
  }
});

test("identical passages encode independently of neighbours, wrong same-size files fail closed", async (t) => {
  const f = await fixture(t);
  await f.write(JSON.stringify(config), join(f.agent, "memory-rag.json"));
  const rag = await loadRagConfig();
  const [alone] = await embedTexts(rag, [query]);
  const [, together] = await embedTexts(rag, [memory, query]);
  assert.equal(alone.length, manifest.dimensions);
  assert.ok(Math.abs(Math.hypot(...alone) - 1) < 1e-6);
  assert.ok(alone.every((n, i) => Math.abs(together[i] - n) < 1e-6));
  closeEmbeddings();

  const bad = join(f.dir, "bad model");
  await mkdir(bad);
  const data = await readFile(join(modelDir, "tokenizer.json"));
  const hash = createHash("sha256").update(data).digest("hex");
  assert.equal(hash, manifest.files.find((spec) => spec.path === "tokenizer.json").sha256);
  const marker = data.indexOf("hello");
  assert.ok(marker >= 0);
  data[marker] = "z".charCodeAt(0);
  await writeFile(join(bad, "tokenizer.json"), data);
  await copyFile(join(modelDir, "model_quantized.onnx"), join(bad, "model_quantized.onnx"));
  assert.equal(await localAssetsPresent(bad), true);
  await assert.rejects(embedTexts({ ...rag, modelDir: bad }, [query]), /校验失败/);
});
