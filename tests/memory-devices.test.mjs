import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture } from "./memory-fixture.mjs";
import * as cloud from "../extensions/project-memory/lib/sync.ts";
import { history, readSnapshot, updateMemory } from "../extensions/project-memory/lib/repository.ts";
import { changeEntry, listEntries } from "../extensions/project-memory/lib/entries.ts";

const initial = "## 目标 (goal)\n- original fact\n";

async function devices(t, firstPull = true) {
  const f = await fixture(t);
  const remote = join(f.dir, "remote.git");
  const git = (...args) => execFileSync("git", args, { cwd: remote, encoding: "utf8", stdio: "pipe" }).trim();
  await mkdir(remote);
  git("init", "--bare");
  const config = { repoUrl: remote, autoSync: false };
  await cloud.saveCloudConfig(config);
  await f.write(initial);
  await f.write("global fact", f.global);
  const push = await cloud.cloudPush(f.project);
  assert.ok(push.ok, push.message);
  const second = join(f.dir, "B"), cwd = join(second, "sample");
  const other = join(cwd, ".pi", "memory.md");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  const A = () => { process.env.PI_CODING_AGENT_DIR = f.agent; };
  const B = () => { process.env.PI_CODING_AGENT_DIR = second; };
  B();
  await cloud.saveCloudConfig(config);
  if (firstPull) {
    const result = await cloud.cloudPull(cwd);
    assert.ok(result.ok, result.message);
    assert.equal((await readFile(other, "utf8")).trim(), initial.trim());
  }
  const remoteText = () => git("show", "HEAD:projects/sample/memory.md");
  return { ...f, A, B, cwd, other, second, remoteText, git };
}

test("an unchanged device cannot undo remote progress by pushing a stale copy", async (t) => {
  const f = await devices(t);
  f.A();
  const next = initial + "- update by A\n";
  await f.write(next);
  assert.equal((await cloud.cloudPush(f.project)).ok, true);
  const head = f.git("rev-parse", "HEAD");
  f.B();
  const stale = await cloud.cloudPush(f.cwd);
  assert.equal(f.remoteText(), next.trim());
  assert.equal(f.git("rev-parse", "HEAD"), head);
  assert.match(stale.message, /pull/);
  assert.equal((await cloud.cloudPull(f.cwd)).ok, true);
  assert.equal((await f.read(f.other)).trim(), next.trim());
  assert.equal((await history(f.other))[0].text.trim(), initial.trim());
  await writeFile(f.other, next.replace(/\n/g, "\r\n"));
  assert.equal((await cloud.cloudPush(f.cwd)).ok, true);
  assert.equal(f.git("rev-parse", "HEAD"), head);
});

test("concurrent edits block both directions before unrelated uploads, with per-scope resolution", async (t) => {
  const f = await devices(t);
  f.A();
  await f.write(initial + "- alice\n");
  assert.equal((await cloud.cloudPush(f.project)).ok, true);
  f.B();
  await writeFile(f.other, initial + "- bob\n");
  await writeFile(join(f.second, "memory.md"), "pending global");
  for (const op of [cloud.cloudPush, cloud.cloudPull]) {
    const result = await op(f.cwd);
    assert.equal(result.ok, false);
    assert.match(result.message, /冲突/);
  }
  assert.match(f.remoteText(), /alice/);
  assert.doesNotMatch(f.git("show", "HEAD:global.md"), /pending/);
  assert.match(await f.read(f.other), /bob/);
  const diff = await cloud.cloudDiff(f.cwd);
  assert.match(diff.message, /alice/);
  assert.match(diff.message, /bob/);
  const conflicts = await cloud.cloudDiff(f.cwd, true);
  assert.match(conflicts.message, /冲突/);
  assert.doesNotMatch(conflicts.message, /pending global/);
  await cloud.cloudResolve(f.cwd, "project", "remote", async () => false);
  assert.match(await f.read(f.other), /bob/);
  const resolved = await cloud.cloudResolve(f.cwd, "project", "remote", async () => true);
  assert.equal(resolved.ok, true, resolved.message);
  assert.match(await f.read(f.other), /alice/);
  assert.match((await history(f.other))[0].text, /bob/);
  assert.equal((await cloud.cloudPush(f.cwd)).ok, true);
  assert.match(f.git("show", "HEAD:global.md"), /pending global/);
});

test("first push cannot replace unknown remote content and resolution rechecks local state", async (t) => {
  const f = await devices(t, false);
  await writeFile(f.other, "local only");
  assert.equal((await cloud.cloudPush(f.cwd)).ok, false);
  const stale = await cloud.cloudResolve(f.cwd, "project", "local", async () => {
    await writeFile(f.other, "new local");
    return true;
  });
  assert.equal(stale.ok, false);
  assert.equal(f.remoteText(), initial.trim());
  const result = await cloud.cloudResolve(f.cwd, "project", "local", async () => true);
  assert.equal(result.ok, true, result.message);
  assert.equal(f.remoteText(), "new local");
});

test("entry state travels with the project but history and the sync base stay local", async (t) => {
  const f = await devices(t);
  f.A();
  const id = listEntries(await readSnapshot(f.file))[0].id;
  await updateMemory(f.file, "pin", (s) => changeEntry(s, "pin", id));
  assert.equal((await cloud.cloudPush(f.project)).ok, true);
  f.B();
  assert.equal((await cloud.cloudPull(f.cwd)).ok, true);
  assert.equal((await readSnapshot(f.other)).entries[0].pinned, true);
  assert.deepEqual(f.git("ls-tree", "-r", "--name-only", "HEAD").split("\n"),
    ["global.md", "projects/sample/memory.entries.json", "projects/sample/memory.md"]);
});

test("local-only changes survive pull and auto sync skips identical content without contacting Git", async (t) => {
  const f = await devices(t);
  await cloud.saveCloudConfig({ ...await cloud.loadCloudConfig(), autoSync: true });
  assert.equal(await cloud.needsAutoPush(f.cwd), false);
  await writeFile(f.other, initial + "- draft\n");
  assert.equal(await cloud.needsAutoPush(f.cwd), true);
  const result = await cloud.cloudPull(f.cwd);
  assert.equal(result.ok, true, result.message);
  assert.match(result.message, /push/);
  assert.match(await f.read(f.other), /draft/);
  assert.doesNotMatch(f.remoteText(), /draft/);
  assert.equal((await cloud.cloudPush(f.cwd)).ok, true);
  assert.equal(await cloud.needsAutoPush(f.cwd), false);
  await writeFile(f.other, "");
  assert.equal(await cloud.needsAutoPush(f.cwd), false);
  assert.match(f.remoteText(), /draft/);
});

test("the remote version is also rechecked after the user confirms a conflict", async (t) => {
  const f = await devices(t, false);
  await writeFile(f.other, "local version");
  const result = await cloud.cloudResolve(f.cwd, "project", "local", async () => {
    f.A();
    await f.write(initial + "- newer remote\n");
    assert.equal((await cloud.cloudPush(f.project)).ok, true);
    f.B();
    return true;
  });
  assert.equal(result.ok, false);
  assert.match(result.message, /变化/);
  assert.match(f.remoteText(), /newer remote/);
  assert.equal(await f.read(f.other), "local version");
});
