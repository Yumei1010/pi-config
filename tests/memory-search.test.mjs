import assert from "node:assert/strict";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fixture } from "./memory-fixture.mjs";
import { listEntries } from "../extensions/project-memory/lib/entries.ts";
import { readSnapshot } from "../extensions/project-memory/lib/repository.ts";
import { loadScopeView, saveIndex } from "../extensions/project-memory/lib/indexing.ts";
import { writeChanges } from "../extensions/project-memory/lib/files.ts";
import { retrieveMemories } from "../extensions/project-memory/lib/retrieval.ts";
import { scoreItems } from "../extensions/project-memory/lib/lexical.ts";

const notes = "## 备注 (notes)\n";
const ids = async (f) => listEntries(await readSnapshot(f.file)).map((e) => e.id.slice(0, 12));

test("warm BM25 reads current locations and annotations, including identifier components", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- src/cache/IndexBuilder.cs\n- unrelated item\n");
  const { index } = await loadScopeView(f.project, "project");
  const items = index.chunks.map((chunk) => ({ scope: "project", chunk }));
  const run = (query) => scoreItems(items, query);
  const first = run("builder")[0];
  assert.equal(first.evidence.expanded, true);
  assert.deepEqual(first.evidence.fields, ["原文"]);
  first.evidence.tokens.push("mutated");
  Object.assign(items[0].chunk, { lineStart: 14, lineEnd: 15, order: 3, sourcePath: "renamed.md" });
  const next = run("builder")[0];
  assert.deepEqual(next.evidence.tokens, ["builder"]);
  assert.equal(next.sourcePath, "renamed.md");
  assert.equal(next.lineStart, 14);
  assert.ok(next.score < first.score);
  assert.deepEqual(run("缓存"), []);
  items[0].chunk.kw.push("缓存");
  assert.deepEqual(run("缓存")[0].evidence.fields, ["关键词"]);
  items[0].chunk.kw.length = 0;
  items[1].chunk.summary = "缓存策略";
  assert.deepEqual(run("缓存")[0].evidence.fields, ["摘要"]);
  items.reverse();
  assert.equal(run("缓存")[0].text, "unrelated item");
  items.shift();
  assert.deepEqual(run("缓存"), []);
});

test("multi-token ties follow source order, independent of term order and warm-up queries", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- beta\n- alpha\n");
  const { index } = await loadScopeView(f.project, "project");
  const items = index.chunks.map((chunk) => ({ scope: "project", chunk: { ...chunk, order: 0 } }));
  for (const q of ["alpha beta", "beta alpha", "alpha beta"]) {
    assert.deepEqual(scoreItems(items, q).map((hit) => hit.text), ["beta", "alpha"]);
  }
});

test("question words alone cannot bring in an unrelated restriction", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- 导出文件不能覆盖原始目录。\n- what is an artifact?\n");
  assert.equal(await f.ask("能不能用容器跑？"), undefined);
  assert.equal(await f.ask("What credentials are needed?"), undefined);
  assert.match(await f.cmd("search 不能"), /不能覆盖/);
  assert.match(await f.cmd("search what"), /artifact/);
});

test("manual search finds exact Chinese bigrams, embedded paths and the tail of a very long entry", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- " + "例".repeat(2400) + "索引 src/cache/IndexBuilder.cs 末尾\n");
  for (const query of ["索引", "IndexBuilder", "末尾"]) {
    const cmd = await f.cmd("search " + query);
    assert.match(cmd, /src\/cache\/IndexBuilder\.cs 末尾/);
    assert.match(cmd, /memory\.md:2-2/);
    assert.ok(cmd.length < 1000);
    const tool = await f.run("search", { query });
    assert.equal(tool.details.hits, 1);
    assert.equal(tool.content[0].text, cmd);
  }
  assert.match(await f.cmd("search 继续"), /没有命中/);
  assert.ok((await retrieveMemories(f.project, "继续")).hits.length > 0);
});

test("command and tool paginate complete manual matches, with explicit scope isolation", async (t) => {
  const f = await fixture(t);
  await f.write(notes + Array.from({ length: 17 }, (_, i) => "- marker " + i).join("\n"));
  await f.write(notes + "- marker global", f.global);
  const page = await f.cmd("search --page 2 marker");
  const result = await f.run("search", { query: "marker", page: 2 });
  assert.equal(result.content[0].text, page);
  assert.equal(result.details.total, 18);
  assert.equal(result.details.page, 2);
  assert.equal((await f.run("search", { query: "marker", scope: "project" })).details.total, 17);
  assert.match(await f.cmd("global search marker"), /marker global/);
  assert.doesNotMatch(await f.cmd("global search marker"), /marker 0/);
  assert.match(await f.cmd("search --page 99 marker"), /页码/);
});

test("precise code lookups do not bring along unrelated records sharing a suffix or error prefix", async (t) => {
  const f = await fixture(t);
  await f.write(notes + [
    "- ERR_DUPLICATE_REQUEST retry token", "- ERR_TIMEOUT_REQUEST socket", "- src/cache/IndexBuilder.cs",
    "- src/cache/IndexReader.cs", "- C++ compiler", "- C# compiler", "- HTTPServer middleware",
  ].join("\n"));
  for (const [query, wanted] of [["ERR_DUPLICATE_REQUEST", "retry token"], ["IndexBuilder", "IndexBuilder.cs"],
    ["src/cache/IndexReader.cs", "IndexReader.cs"], ["C++", "C++ compiler"], ["C#", "C# compiler"], ["HTTP", "HTTPServer"]]) {
    const result = await f.run("search", { query });
    assert.equal(result.details.total, 1, query);
    assert.ok(result.content[0].text.includes(wanted), query);
  }
  assert.equal((await f.run("search", { query: "ERR_MISSING_REQUEST" })).details.total, 0);
});

test("entry identities survive explicit edits, state follows history and only active entries are injected", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- v1 deployment\n- v2 deployment\n- archived deployment\n- finished deployment\n");
  const [old, current, archived, finished] = await ids(f);
  await f.cmd("pin " + old);
  await f.cmd("supersede " + old + " " + current);
  await f.cmd("archive " + archived);
  await f.cmd("done " + finished);
  await f.cmd("verify " + current);
  await f.cmd("edit " + current + " v3 deployment");
  const entries = await f.cmd("entries");
  assert.match(entries, new RegExp(current + ".*固定.*v3 deployment"));
  assert.doesNotMatch(entries, /核实于/);
  const response = await f.ask("deployment");
  assert.match(response, /v3 deployment/);
  assert.match(response, new RegExp(current));
  assert.doesNotMatch(response, /v1|archived|finished/);
  const explicit = await f.cmd("search deployment");
  for (const state of ["已替代", "已归档", "已完成", "固定"]) assert.ok(explicit.includes(state), explicit);
  const explain = await f.cmd("explain deployment");
  assert.match(explain, /BM25/);
  assert.match(explain, /原文/);
  assert.match(explain, /已归档/);
  assert.match(explain, /已替代/);
  const rewrite = await f.run("rewrite", { content: notes + "- lose pins" });
  assert.match(rewrite.content[0].text, /固定/);
  assert.match(await f.read(), /v3 deployment/);
});

test("explain shows keyword and summary evidence and can account for selection limits", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- procedure for releases\n- this is unrelated\n");
  const { index } = await loadScopeView(f.project, "project");
  Object.assign(index.chunks[0], { kw: ["发布规范"], summary: "发布规范指南", enriched: true });
  await saveIndex(f.file, index);
  const explain = await f.cmd("explain 发布规范");
  assert.match(explain, /关键词/);
  assert.match(explain, /摘要/);
  assert.match(explain, /入选/);
  assert.match(explain, /memory\.md:2/);
  assert.doesNotMatch(explain, /this is unrelated/);
});

test("injection deduplicates just the already-present entries, then resets on tree navigation", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- redwood common\n- bluefin common\n");
  assert.match(await f.ask("redwood"), /redwood common/);
  const second = await f.ask("common");
  assert.match(second, /bluefin common/);
  assert.doesNotMatch(second, /redwood common/);
  assert.equal(await f.ask("redwood"), undefined);
  assert.match(await f.cmd("explain redwood"), /已注入/);
  await f.write(notes + "- redwood common changed\n- bluefin common\n");
  const changed = await f.ask("common");
  assert.match(changed, /redwood common changed/);
  assert.doesNotMatch(changed, /bluefin common/);
  await f.emit("session_tree");
  assert.match(await f.ask("common"), /bluefin common/);
});

test("budget includes citations, instructions and only relevant recent file changes", async (t) => {
  const f = await fixture(t);
  await f.write(notes + Array.from({ length: 20 }, (_, i) => "- render " + i + "渲染".repeat(84)).join("\n"));
  const timestamp = Date.now();
  await writeChanges(f.project, [
    { path: "src/render.ts", timestamp, tool: "edit" },
    { path: "docs/billing.txt", timestamp, tool: "write" },
    { path: "old/render.ts", timestamp: 1, tool: "edit" },
    { path: "../render.ts", timestamp, tool: "edit" },
    { path: ".pi/render.ts", timestamp, tool: "edit" },
  ]);
  const content = await f.ask("render");
  assert.ok(content.length <= 2200, content.length);
  assert.ok(Math.ceil(Buffer.byteLength(content) / 3) <= 1100);
  assert.doesNotMatch(content, /billing|old\/render|\.\.\/render|\.pi\/render/);
  assert.match(content, /src\/render\.ts/);
  assert.match(await f.cmd("explain render"), /预算|数量上限/);
});

test("real Pi context projection survives reload and forgets omitted, edited or compacted injections", async (t) => {
  const f = await fixture(t);
  const manager = SessionManager.inMemory(f.project);
  f.ctx.sessionManager = manager;
  await f.write(notes + "- redwood snapshot");
  const ask = async () => (await f.emit("before_agent_start", { messageType: "user", prompt: "redwood" }))?.message;
  const remember = async () => {
    const message = await ask();
    assert.match(message.content, /redwood snapshot/);
    assert.ok(message.details);
    assert.doesNotMatch(JSON.stringify(message.details), /redwood|snapshot/);
    return manager.appendCustomMessageEntry(message.customType, message.content, message.display, message.details);
  };
  const first = await remember();
  await f.emit("session_start");
  assert.equal(await ask(), undefined);
  manager.appendContextEdit(first, null);
  const second = await remember();
  manager.appendContextEdit(second, { content: "changed externally" });
  await remember();
  assert.equal(await ask(), undefined);
  manager.appendCompaction("summary", undefined, 1000);
  await f.emit("session_compact");
  await remember();
});

test("a different excerpt of the same long line can be injected when the first one hides the answer", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- redwood " + "段落".repeat(1200) + " bluefin");
  assert.doesNotMatch(await f.ask("redwood"), /bluefin/);
  assert.match(await f.ask("bluefin"), /bluefin/);
  assert.equal(await f.ask("bluefin"), undefined);
});

test("one incidental identifier component is a search hint, not automatic evidence for a long question", async (t) => {
  const f = await fixture(t);
  await f.write(notes + "- DatabaseConnectionPool warmup\n- QueueRunner worker\n- AudioBridge channel\n- Dashboard widgets");
  const question = "describe railway connection times tomorrow morning";
  assert.match(await f.cmd("search " + question), /DatabaseConnectionPool/);
  assert.equal(await f.ask(question), undefined);
  assert.match(await f.cmd("explain " + question), /仅命中一个标识符拆词/);
  assert.match(await f.ask("how does the database connection pool work"), /DatabaseConnectionPool/);
  await f.emit("session_compact");
  assert.match(await f.ask("DatabaseConnectionPool"), /DatabaseConnectionPool/);
});
