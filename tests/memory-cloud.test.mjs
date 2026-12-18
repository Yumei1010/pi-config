import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, writeFile, readFile, rm, symlink, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudPull, cloudPush, cloudResolve, cloudStatus, saveCloudConfig } from "../extensions/project-memory/lib/sync.ts";

async function setup(t, { empty = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-cloud-export-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  const agent = join(dir, "agent");
  const project = join(dir, "sample");
  const remote = join(dir, "remote.git");
  const repo = join(agent, "memory-cloud");
  const git = (args, cwd = dir) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(agent); await mkdir(join(project, ".pi"), { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agent;
  git(["init", "--bare", remote]);
  if (!empty) {
    git(["clone", remote, repo]);
    git(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "--allow-empty", "-m", "init"], repo);
    git(["push", "-u", "origin", "HEAD"], repo);
  }
  await writeFile(join(agent, "memory-cloud.json"), JSON.stringify({ repoUrl: remote, autoSync: false }));
  const global = "## 备注 (notes)\n- 全局事实\n";
  const local = "## 目标 (goal)\n- 项目事实\n";
  await writeFile(join(agent, "memory.md"), global);
  await writeFile(join(project, ".pi/memory.md"), local);
  return { dir, agent, project, remote, repo, git, global, local };
}

test("cloud push exports only Markdown sources to a bare remote without SQLite caches", async (t) => {
  const { project, repo, remote, git, global, local } = await setup(t);
  const result = await cloudPush(project);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(git(["ls-tree", "-r", "--name-only", "HEAD"], repo).split("\n"), ["global.md", "projects/sample/memory.md"]);
  assert.equal(await readFile(join(repo, "global.md"), "utf8"), global);
  assert.equal(await readFile(join(repo, "projects/sample/memory.md"), "utf8"), local);
  assert.equal(git(["rev-parse", "HEAD"], repo), git(["rev-parse", "HEAD"], remote));
  assert.equal((await cloudPush(project)).ok, true);
  assert.equal(git(["status", "--porcelain"], repo), "");
});

test("cloud push leaves unrelated staged files and untracked caches in the clone", async (t) => {
  const { repo, remote, project, git } = await setup(t);
  await writeFile(join(repo, "memory.sqlite"), "cache");
  await writeFile(join(repo, "private.txt"), "unrelated");
  git(["add", "private.txt"], repo);
  const before = git(["status", "--porcelain"], repo);
  const result = await cloudPush(project);
  assert.equal(result.ok, true, result.message);
  assert.deepEqual(git(["ls-tree", "-r", "--name-only", "HEAD"], remote).split("\n"), ["global.md", "projects/sample/memory.md"]);
  assert.equal(git(["status", "--porcelain"], repo), before);
  assert.equal((await cloudPush(project)).ok, true);
  assert.equal(git(["status", "--porcelain"], repo), before);
});

test("changing the configured repository or adding another push URL blocks stale clone access", async (t) => {
  const { dir, agent, repo, remote, project, git, global } = await setup(t);
  const other = join(dir, "other.git");
  git(["init", "--bare", other]);
  const before = git(["rev-parse", "HEAD"], remote);
  await saveCloudConfig({ repoUrl: other, autoSync: false });
  assert.equal((await cloudPush(project)).ok, false);
  assert.equal(git(["rev-parse", "HEAD"], remote), before);
  await writeFile(join(repo, "global.md"), "stale data");
  assert.equal((await cloudPull(project)).ok, false);
  assert.equal(await readFile(join(agent, "memory.md"), "utf8"), global);
  assert.match(await cloudStatus(project), /origin/);

  await saveCloudConfig({ repoUrl: remote, autoSync: false });
  git(["remote", "set-url", "--add", "--push", "origin", remote], repo);
  git(["remote", "set-url", "--add", "--push", "origin", other], repo);
  assert.equal((await cloudPush(project)).ok, false);
  assert.equal(git(["rev-parse", "HEAD"], remote), before);
  assert.equal(git(["ls-remote", "--heads", other]), "");
});

test("a rejected push is retried with a clean checkout, including the initial commit", async (t) => {
  const { repo, remote, project, git } = await setup(t, { empty: true });
  git(["config", "receive.hideRefs", "refs/heads/"], remote);
  assert.equal((await cloudPush(project)).ok, false);
  const pending = git(["rev-parse", "HEAD"], repo);
  assert.equal(git(["status", "--porcelain"], repo), "");
  assert.equal(git(["ls-remote", "--heads", remote]), "");
  git(["config", "--unset", "receive.hideRefs"], remote);
  const retry = await cloudPush(project);
  assert.equal(retry.ok, true, retry.message);
  assert.equal(git(["rev-parse", "HEAD"], remote), pending);
});

test("cloud push and pull catch unrelated files even when added and removed on a merged branch", async (t) => {
  const { repo, remote, project, git } = await setup(t);
  const before = git(["rev-parse", "HEAD"], remote);
  git(["config", "user.name", "Test"], repo);
  git(["config", "user.email", "test@local"], repo);
  git(["checkout", "-b", "private-work"], repo);
  await writeFile(join(repo, "private.txt"), "unrelated");
  git(["add", "private.txt"], repo);
  git(["commit", "-m", "private"], repo);
  await rm(join(repo, "private.txt"));
  git(["commit", "-am", "remove private file"], repo);
  git(["checkout", "-"], repo);
  git(["merge", "--no-ff", "private-work", "-m", "merged"], repo);
  assert.equal(git(["diff", "--name-only", before, "HEAD"], repo), "");
  const push = await cloudPush(project);
  assert.equal(push.ok, false);
  assert.match(push.message, /范围外/);
  assert.equal((await cloudPull(project)).ok, false);
  assert.equal(git(["rev-parse", "HEAD"], remote), before);
  assert.equal(git(["status", "--porcelain"], repo), "");
});

test("a new version cannot silently publish superseded content left behind by a rejected push", async (t) => {
  const { repo, remote, project, git } = await setup(t, { empty: true });
  git(["config", "receive.hideRefs", "refs/heads/"], remote);
  assert.equal((await cloudPush(project)).ok, false);
  const pending = git(["rev-parse", "HEAD"], repo);
  git(["config", "--unset", "receive.hideRefs"], remote);
  await writeFile(join(project, ".pi/memory.md"), "");
  assert.equal((await cloudPush(project)).ok, false);
  await writeFile(join(project, ".pi/memory.md"), "replacement for a cleared secret");
  const retry = await cloudPush(project);
  assert.equal(retry.ok, false);
  assert.match(retry.message, /未推送/);
  assert.equal(git(["ls-remote", "--heads", remote]), "");
  assert.equal(git(["rev-parse", "HEAD"], repo), pending);
  assert.equal(git(["status", "--porcelain"], repo), "");
});

test("cloud pull uses only committed remote Markdown, ignoring stale files in the checkout", async (t) => {
  const { dir, agent, repo, remote, project, git, local } = await setup(t);
  const peer = join(dir, "peer");
  git(["clone", remote, peer]);
  await writeFile(join(peer, "global.md"), "## 备注 (notes)\n- 远端\n");
  git(["add", "global.md"], peer);
  git(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "-m", "another machine"], peer);
  git(["push"], peer);
  await mkdir(join(repo, "projects/sample"), { recursive: true });
  await writeFile(join(repo, "projects/sample/memory.md"), "stale");
  await writeFile(join(repo, ".git/info/exclude"), "projects/\n");
  // A first import with two different nonempty versions now requires an explicit choice.
  assert.match((await cloudPull(project)).message, /冲突/);
  const choice = await cloudResolve(project, "global", "remote", async () => true);
  assert.ok(choice.ok, choice.message);
  const result = await cloudPull(project);
  assert.equal(result.ok, true, result.message);
  assert.match(await readFile(join(agent, "memory.md"), "utf8"), /远端/);
  assert.equal(await readFile(join(project, ".pi/memory.md"), "utf8"), local);
  assert.equal(git(["rev-parse", "HEAD"], repo), git(["rev-parse", "HEAD"], remote));
});

test("cloud push validates every target before writing through a directory symlink or junction", async (t) => {
  const { dir, project, repo, remote, git } = await setup(t);
  const before = git(["rev-parse", "HEAD"], remote);
  const outside = join(dir, "outside");
  await mkdir(join(outside, "sample"), { recursive: true });
  await writeFile(join(outside, "sample/memory.md"), "unrelated");
  await writeFile(join(repo, "global.md"), "unchanged");
  await symlink(outside, join(repo, "projects"), process.platform === "win32" ? "junction" : "dir");
  const result = await cloudPush(project);
  assert.equal(await readFile(join(outside, "sample/memory.md"), "utf8"), "unrelated");
  assert.equal(await readFile(join(repo, "global.md"), "utf8"), "unchanged");
  assert.equal(result.ok, false);
  assert.match(result.message, /projects\/sample\/memory\.md/);
  assert.equal(git(["rev-parse", "HEAD"], remote), before);
});

test("cloud push rejects linked destination files", async (t) => {
  const { dir, project, repo } = await setup(t);
  const outside = join(dir, "unrelated.txt");
  await writeFile(outside, "unrelated");
  await link(outside, join(repo, "global.md"));
  const result = await cloudPush(project);
  assert.equal(await readFile(outside, "utf8"), "unrelated");
  assert.equal(result.ok, false);
});

test("cloud status reports the local and remote commits of the actual sync branch", async (t) => {
  const { project, repo, remote, git } = await setup(t);
  git(["checkout", "-b", "memory/alternate"], repo);
  git(["push", "-u", "origin", "HEAD"], repo);
  const push = await cloudPush(project);
  assert.equal(push.ok, true, push.message);
  const synced = git(["rev-parse", "refs/heads/memory/alternate"], remote);
  assert.notEqual(synced, git(["rev-parse", "HEAD"], remote));
  git(["-c", "user.name=Test", "-c", "user.email=test@local", "commit", "--allow-empty", "-m", "pending"], repo);
  const local = git(["rev-parse", "HEAD"], repo);
  const status = await cloudStatus(project);
  assert.match(status, /memory\/alternate/);
  assert.ok(status.includes(local.slice(0, 7)), status);
  assert.ok(status.includes(synced.slice(0, 7)), status);
});
