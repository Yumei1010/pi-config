import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { link, mkdir, readdir, symlink, writeFile } from "node:fs/promises";
import { fixture } from "./memory-fixture.mjs";
import { searchMemories, retrieveMemories } from "../extensions/project-memory/lib/retrieval.ts";

test("subscriptions are by full project path and only an explicit subscription makes a library visible", async (t) => {
  const f = await fixture(t);
  const peer = join(f.dir, "elsewhere", "sample");
  await mkdir(join(peer, ".pi"), { recursive: true });
  await writeFile(join(peer, ".pi", "memory-libraries.json"), JSON.stringify(["godot-csharp"]));
  await f.write("## 决策 (decisions)\n- project-only private marker\n");
  assert.match(await f.cmd("library append godot-csharp TileMapLayer replace cells"), /订阅/);
  await f.cmd("library subscribe godot-csharp");
  await f.cmd("library append godot-csharp TileMapLayer replace cells");
  assert.match(await f.cmd("library list"), /godot-csharp/);
  const hit = await f.ask("TileMapLayer");
  assert.match(hit, /共享库 godot-csharp/);
  assert.match(hit, /replace cells/);
  assert.doesNotMatch((await retrieveMemories(f.project, "继续")).block, /TileMapLayer/);
  assert.equal((await f.run("search", { query: "TileMapLayer", scope: "project" })).details.hits, 0);
  assert.equal((await f.run("search", { query: "TileMapLayer", scope: "global" })).details.hits, 0);
  assert.equal((await f.run("search", { query: "TileMapLayer", scope: "all" })).details.hits, 1);
  assert.equal((await searchMemories(peer, "TileMapLayer")).length, 0);
  f.ctx.cwd = peer;
  await f.cmd("library subscribe godot-csharp");
  assert.match(await f.cmd("search TileMapLayer"), /共享库 godot-csharp/);
  assert.match(await f.cmd("search private"), /没有命中/);
  await f.cmd("library unsubscribe godot-csharp");
  assert.equal((await searchMemories(peer, "TileMapLayer")).length, 0);
  assert.equal((await searchMemories(f.project, "TileMapLayer")).length, 1);
  const dir = join(f.agent, "memory-libraries", "godot-csharp");
  assert.doesNotMatch(await f.read(join(dir, "memory.md")), /private/);
  assert.ok(!(await readdir(dir)).includes("memory.sqlite"));
});

test("library path traversal, device names and linked sources never become shared scopes", async (t) => {
  const f = await fixture(t);
  const root = join(f.agent, "memory-libraries");
  for (const name of ["../outside", "C:\\path", "con", "LPT3", ".git", "a/b"]) {
    assert.match(await f.cmd("library subscribe " + name), /库名/);
  }
  await mkdir(root, { recursive: true });
  await f.write("sensitive-marker", f.global);
  await symlink(f.local, join(root, "linked"), process.platform === "win32" ? "junction" : "dir");
  assert.match(await f.cmd("library subscribe linked"), /链接/);
  await f.cmd("library subscribe safe");
  await mkdir(join(root, "safe"), { recursive: true });
  await link(f.global, join(root, "safe", "memory.md"));
  assert.match(await f.cmd("library append safe dangerous"), /链接/);
  assert.equal(await f.read(f.global), "sensitive-marker");
  await f.write("local-only-marker");
  assert.equal((await searchMemories(f.project, "local-only-marker"))[0].scope, "project");
  assert.match(await f.cmd("doctor"), /链接/);
});

test("runtime scope validation rejects attempts to use the model tool to modify a shared library", async (t) => {
  const f = await fixture(t);
  await f.write("unchanged");
  await f.cmd("library subscribe godot");
  const result = await f.run("rewrite", { scope: "library:godot", content: "unsafe" });
  assert.match(result.content[0].text, /scope/);
  assert.equal(await f.read(), "unchanged");
});

test("library management shares history and state rules but cannot clear a project or library", async (t) => {
  const f = await fixture(t);
  await f.write("project-only");
  await f.cmd("library subscribe common");
  await f.cmd("library append common sentry snippet");
  const manage = (request) => f.cmd("library manage common " + request);
  const id = (await manage("entries")).match(/\b[a-f0-9]{12}\b/)[0];
  await manage("edit " + id + " updated snippet");
  assert.match(await manage("diff"), /sentry snippet/);
  await manage("archive " + id);
  assert.equal(await f.ask("updated"), undefined);
  assert.match(await f.cmd("search updated"), /已归档/);
  assert.match(await manage("clear"), /取消订阅/);
  assert.equal(await f.read(), "project-only");
  assert.equal(f.confirmations.length, 0);
  assert.equal((await readdir(join(f.agent, "memory-libraries", "common"))).includes("memory.sqlite"), false);
});
