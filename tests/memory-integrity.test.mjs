import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { readdir, writeFile } from "node:fs/promises";
import { fixture } from "./memory-fixture.mjs";
import { changeEntry, listEntries } from "../extensions/project-memory/lib/entries.ts";
import { history, readSnapshot, revisionOf, updateMemory, snapshotDiff } from "../extensions/project-memory/lib/repository.ts";
import { writeChanges } from "../extensions/project-memory/lib/files.ts";
import { searchMemories } from "../extensions/project-memory/lib/retrieval.ts";

const sample = "## 备注 (notes)\n- base\n";
test("a bounded preview keeps both sides of conflicts in a very long paragraph", () => {
  const version = (value) => ({ text: "x".repeat(8000) + value + "z".repeat(8000), entries: [] });
  const preview = snapshotDiff(version("before-marker"), version("after-marker"), 1300);
  assert.match(preview, /before-marker/);
  assert.match(preview, /after-marker/);
  assert.ok(preview.length <= 1300);
});
test("rewrite uses this session's last read even when the model omits its revision", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  await f.write(sample + "- global-only", f.global);
  await f.run("read", { scope: "project", section: "notes" });
  await f.run("read", { scope: "global" });
  await f.write(sample + "- outside");
  const stale = await f.run("rewrite", { content: "stale" });
  assert.match(stale.content[0].text, /变化/);
  assert.match(await f.read(), /outside/);
  await f.run("read");
  await f.run("rewrite", { content: "accepted" });
  assert.equal(await f.read(), "accepted");
  assert.match(await f.cmd("global notes"), /global-only/);
  assert.doesNotMatch(await f.cmd("global notes"), /accepted/);
});

test("concurrent appends retain both writers and revisions reject a lost update", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  const revision = revisionOf(await readSnapshot(f.file));
  const append = (content) => f.run("append", { section: "notes", content });
  await Promise.all([append("newest"), append("concurrent"), append("concurrent")]);
  const current = await readSnapshot(f.file);
  const items = listEntries(current);
  assert.equal(items.length, 3);
  assert.equal(items.find((item) => item.text === "concurrent").meta.source, "model");
  assert.equal((await history(f.file)).length, 2);
  const response = await f.run("rewrite", { content: sample, revision });
  assert.match(response.content[0].text, /变化/);
  assert.equal(await f.read(), current.text);
  assert.ok(!JSON.stringify(current.entries).includes("concurrent"));
});

test("separate Node processes serialize read-modify-write and retain both histories", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  const module = new URL("../extensions/project-memory/lib/repository.ts", import.meta.url);
  const child = `
    import { updateMemory } from ${JSON.stringify(module.href)};
    const [, file, name] = process.argv;
    for (let i = 0; i < 4; i++) {
      await updateMemory(file, name, (s) => ({ ...s, text: s.text + "- " + name + i + "\\n" }), undefined, { cache: false });
    }
  `;
  const run = (id) => promisify(execFile)(process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", child, f.file, id],
    { cwd: f.dir, windowsHide: true, timeout: 45000 });
  await Promise.all([run("A"), run("B")]);
  const current = await f.read();
  for (const id of ["A", "B"]) for (let i = 0; i < 4; i++) assert.ok(current.includes("- " + id + i));
  assert.equal((await history(f.file)).length, 8);
  assert.ok(!(await readdir(f.local)).some((p) => /\.(lock|tmp)$/.test(p)));
});

test("reintroducing an edited entry's original text cannot hijack the old identity", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  const id = listEntries(await readSnapshot(f.file))[0].id;
  await f.cmd("edit " + id + " newest");
  await f.cmd("pin " + id);
  await f.run("append", { section: "notes", content: "base" });
  const items = listEntries(await readSnapshot(f.file));
  assert.equal(items.length, 2);
  assert.equal(new Set(items.map((i) => i.id)).size, 2);
  assert.equal(items.find((i) => i.id === id).text, "newest");
  const newItem = items.find((i) => i.text === "base");
  assert.equal(newItem.meta.pinned, false);
  assert.match(await f.cmd("archive " + newItem.id), /已更新/);
  assert.equal((await searchMemories(f.project, "base"))[0].meta.state, "archived");
});

test("keep the most recent 20 unique revisions and stop on history corruption", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  for (let i = 0; i < 23; i++) {
    await updateMemory(f.file, "revision", () => ({ text: sample + "- rev " + i, entries: [] }), undefined, { cache: false });
  }
  const saved = await history(f.file);
  assert.equal(saved.length, 20);
  assert.match(saved.at(-1).text, /rev 2$/);
  const before = await f.read();
  await writeFile(join(f.local, "memory.history.json"), "{}");
  assert.match((await f.run("rewrite", { content: "unsafe change" })).content[0].text, /历史/);
  assert.equal(await f.read(), before);
  await f.cmd("clear");
  assert.equal(await f.read(), "");
});

test("metadata-only diffs show the changed ID and state, restore rechecks the preview", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  const id = listEntries(await readSnapshot(f.file))[0].id;
  await updateMemory(f.file, "pin", (s) => changeEntry(s, "pin", id));
  const diff = await f.cmd("diff");
  assert.ok(diff.includes(id.slice(0, 12)), diff);
  assert.match(diff, /固定/);
  const previous = (await history(f.file))[0];
  f.ctx.ui.confirm = async () => { await f.write(sample + "- concurrent"); return true; };
  await f.cmd("restore " + previous.revision);
  assert.match(await f.read(), /concurrent/);
  assert.match(f.notices.at(-1), /变化/);
});

test("clearing project memory also forgets tracked paths without touching global memory", async (t) => {
  const f = await fixture(t);
  await f.write(sample);
  await f.write(sample, f.global);
  await writeChanges(f.project, [{ path: "persisted.ts", tool: "edit", timestamp: Date.now() }]);
  await f.emit("tool_result", { toolName: "edit", input: {path: "unflushed.ts"} });
  await f.cmd("clear");
  await f.emit("agent_settled");
  assert.ok(!(await readdir(f.local)).includes("changes.json"));
  assert.equal(await f.read(f.global), sample);
  assert.doesNotMatch(String(await f.ask("persisted unflushed")), /persisted\.ts|unflushed\.ts/);
});
