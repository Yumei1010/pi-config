import assert from "node:assert/strict";
import { test } from "node:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./memory-fixture.mjs";
import { saveIndex, loadScopeView } from "../extensions/project-memory/lib/indexing.ts";
import { databasePath, readVectors, saveVectors } from "../extensions/project-memory/lib/store.ts";

const sample = "## 目标 (goal)\n- original-marker\n";

test("invalid all-scoped operations never fall through to project data", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  await f.write("global-marker", f.global);
  for (const operation of ["read", "clear", "rewrite", "append"]) {
    const response = await f.run(operation, { scope: "all", content: "wrong", section: "notes" });
    assert.match(response.content[0].text, /scope=all/);
    assert.equal(await f.read(), sample);
    assert.equal(await f.read(f.global), "global-marker");
  }
  assert.equal(f.confirmations.length, 0);
});

test("model clear needs positive confirmation, including in noninteractive mode", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  f.ctx.hasUI = false;
  await f.run("clear");
  assert.equal(await f.read(), sample);
  f.ctx.hasUI = true;
  f.ctx.ui.confirm = async () => false;
  await f.run("clear");
  assert.equal(await f.read(), sample);
});

test("confirmed tool and command clear remove local source history, JSON and vector data only in the selected scope", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  await f.write(sample, f.global);
  for (const scope of ["project", "global"]) {
    const file = scope === "project" ? f.file : f.global;
    const dir = scope === "project" ? f.local : f.agent;
    await f.run("append", { scope, section: "notes", content: "another-marker" });
    const { index } = await loadScopeView(f.project, scope);
    await saveIndex(file, index);
    saveVectors(index, "fixture", [{ id: index.chunks[0].id, vector: [1, 0] }]);
    assert.equal(readVectors(index, "fixture").size, 1);
    if (scope === "project") {
      await f.run("clear");
      assert.equal(await f.read(f.global), sample);
    } else await f.cmd("clear-global");
    assert.equal(await f.read(file), "");
    const contents = await readdir(dir);
    assert.ok(!contents.includes("memory.index.json"));
    assert.ok(!contents.includes("memory.history.json"));
    assert.ok(!contents.includes("memory.entries.json"));
    assert.ok(!contents.some((name) => join(dir, name).startsWith(databasePath(file))));
  }
  assert.equal(f.confirmations.length, 2);
});

test("a clear confirmed against an old version cannot remove intervening edits", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  f.ctx.ui.confirm = async () => { await f.write("changed while confirming"); return true; };
  await f.cmd("clear");
  assert.equal(await f.read(), "changed while confirming");
  assert.match(f.notices.at(-1), /变化|变更/);
});

test("one autosave per compaction cycle, with independent critical alerts and fresh injection", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  assert.match(await f.ask("original-marker"), /original-marker/);
  assert.equal(await f.ask("original-marker"), undefined);
  for (const p of [79, 81, 96, 97]) await f.turn(p);
  assert.equal(f.prompts.length, 1);
  assert.equal(f.notices.filter((n) => n.includes("临界")).length, 1);
  await f.emit("session_compact");
  for (const p of [30, 82]) await f.turn(p);
  assert.equal(f.prompts.length, 2);
  assert.match(await f.ask("original-marker"), /original-marker/);
  await f.emit("session_compact");
  await f.turn(96);
  assert.equal(f.prompts.length, 3);
  assert.equal(f.notices.filter((n) => n.includes("临界")).length, 2);
});

test("atomic changes retain previous versions, restore is itself reversible and stale rewrites fail", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  const { details } = await f.run("read");
  assert.match(details.revision, /^[a-f0-9]{64}$/);
  await f.run("rewrite", { content: "## 目标 (goal)\n- updated-marker", revision: details.revision });
  const changed = await f.read();
  assert.match(changed, /updated-marker/);
  const conflict = await f.run("rewrite", { content: "outdated", revision: details.revision });
  assert.match(conflict.content[0].text, /变化|变更/);
  assert.equal(await f.read(), changed);
  const history = await f.cmd("history");
  const id = history.match(/\b[a-f0-9]{12}\b/)?.[0];
  assert.ok(id, history);
  assert.match(await f.cmd("diff " + id), /original-marker/);
  await f.cmd("restore " + id);
  assert.equal(await f.read(), sample);
  assert.match(await f.cmd("diff"), /updated-marker/);
  assert.deepEqual((await readdir(f.local)).filter((p) => p.endsWith(".tmp")), []);
});
