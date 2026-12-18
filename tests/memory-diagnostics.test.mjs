import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { readdir, writeFile } from "node:fs/promises";
import { fixture } from "./memory-fixture.mjs";
import { databasePath } from "../extensions/project-memory/lib/store.ts";

const usage = { input: 30, output: 10, cacheRead: 5, cacheWrite: 0, totalTokens: 45,
  cost: { input: 0.1, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.12 } };
function enableWorker(f, complete) {
  f.ctx.model = { provider: "fixture", id: "worker" };
  f.ctx.modelRegistry.complete = complete;
}

test("doctor detects structural problems and broken caches without writes, requests or memory content", async (t) => {
  const f = await fixture(t);
  await f.write("## 备注 (notes)\n- secret-marker\n## notes\n- secret-marker");
  await f.write("broken-index", join(f.local, "memory.index.json"));
  await f.write("broken-database", databasePath(f.file));
  await f.write("broken-history", join(f.local, "memory.history.json"));
  await f.write("broken-state", join(f.agent, "memory-cloud-state.json"));
  await f.write("123", f.file + ".lock");
  const files = await readdir(f.local);
  enableWorker(f, async () => assert.fail("no worker"));
  t.mock.method(globalThis, "fetch", () => assert.fail("offline doctor"));
  const result = await f.cmd("doctor");
  for (const label of ["重复章节", "重复条目", "SQLite", "索引", "历史", "云同步", "锁"]) assert.ok(result.includes(label), result);
  assert.doesNotMatch(result, /secret-marker/);
  assert.deepEqual(await readdir(f.local), files);
  assert.equal(await f.read(databasePath(f.file)), "broken-database");
});

test("stats distinguish matched queries, duplicate suppression, manual results and real worker usage", async (t) => {
  const f = await fixture(t);
  await f.write("## 备注 (notes)\n- redwood\n- evergreen");
  await f.ask("redwood");
  await f.ask("redwood");
  await f.ask("irrelevant");
  await f.cmd("search redwood");
  await f.run("search", {query: "unmatched"});
  await f.cmd("explain redwood");
  let runs = 0;
  enableWorker(f, async (_, context) => {
    runs++;
    const body = context.messages[0].content.split("\n").map((r) => ({ id: r.split("\t")[0], kw: ["tree"] }));
    return { usage, responseModel: "actual-worker", stopReason: runs === 1 ? "length" : "stop",
      content: [{ type: "text", text: JSON.stringify(body) }] };
  });
  await f.run("index", { scope: "project" });
  assert.equal(runs, 3);
  assert.equal(f.usage.length, 3);
  assert.ok(f.usage.every((r) => r.kind === "project-memory" && r.model === "actual-worker" && r.usage.totalTokens === 45));
  const text = await f.cmd("stats");
  for (const part of ["自动命中 2/3", "手动命中 1/2", "注入 1 条", "重复跳过 1 条", "135 tokens", "0.36"]) assert.ok(text.includes(part), text);
  assert.doesNotMatch(text, /redwood|evergreen/);
  await f.emit("session_compact");
  assert.match(await f.cmd("stats"), /自动命中 2\/3/);
  f.ctx.model = undefined;
  await f.emit("session_start");
  assert.match(await f.cmd("stats"), /自动命中 0\/0/);
});

test("broken entry metadata isolates only its own scope, without exposing archived content or raw errors", async (t) => {
  const f = await fixture(t);
  await f.write("## 备注 (notes)\n- shared project-visible");
  await f.write("## 备注 (notes)\n- shared global-archived", f.global);
  await f.write("sensitive-parse-fragment", join(f.agent, "memory.entries.json"));
  const result = await f.cmd("search shared");
  assert.match(result, /project-visible/);
  assert.match(result, /跳过.*全局/);
  assert.doesNotMatch(result, /global-archived|sensitive-parse/);
  const injection = await f.ask("shared");
  assert.match(injection, /project-visible/);
  assert.doesNotMatch(injection, /global-archived|sensitive-parse/);
  const malformed = await f.run("append", { scope: "global", section: "notes", content: "change" });
  assert.doesNotMatch(malformed.content[0].text, /sensitive-parse/);
  assert.match(malformed.content[0].text, /元数据/);
  assert.match(await f.cmd("doctor"), /全局.*元数据/);
});

test("usage from rejected worker output is counted, but shutdown never charges the next session", async (t) => {
  const f = await fixture(t);
  await f.write("## 备注 (notes)\n- redwood");
  enableWorker(f, async () => ({ usage, content: [{ type: "text", text: "malformed" }] }));
  await f.run("index", { scope: "project" });
  assert.ok(f.usage.length > 0);
  const previous = f.usage.length;
  let finish;
  const started = new Promise((resolve) => {
    enableWorker(f, async () => new Promise((done) => { finish = done; resolve(); }));
  });
  const work = f.run("index", { scope: "project" });
  await started;
  await f.emit("session_shutdown");
  finish({ usage, content: [] });
  await work;
  assert.equal(f.usage.length, previous);
});
