import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { atomicWrite } from "./files.ts";
const CLOUD_DIR = "memory-cloud";
export interface CloudConfig { repoUrl: string; autoSync: boolean; }

export function cloudRepoDir(): string {
  return join(getAgentDir(), CLOUD_DIR);
}

/** 执行 git 命令，返回退出码与输出 */
async function git(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
      (err, stdout, stderr) => {
        const rawCode = (err as { code?: unknown } | null)?.code;
        // rev-parse 和 diff 用状态码 1 表示正常查询结果，启动失败、超时须另行区分。
        resolve({ code: err ? (typeof rawCode === "number" ? rawCode : 128) : 0, stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

/** 项目标识：目录名（云端 projects/ 下的子目录名） */
export function projectSlug(cwd: string): string {
  return basename(cwd) || "root";
}

/** 逐级检查导出路径。lstat 不跟随符号链接或 Windows 目录联接。 */
async function validExportPath(repo: string, path: string): Promise<boolean> {
  const parts = path.split("/");
  if (parts.includes("..") || parts.includes(".")) return false;
  let current = repo;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    try {
      const stat = await lstat(current);
      if (stat.isSymbolicLink()) return false;
      if (i === parts.length - 1) return stat.isFile() && stat.nlink === 1;
      if (!stat.isDirectory()) return false;
    } catch (error) {
      // 首个缺失的组件及其下级将在导出时创建。
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }
  return false;
}

// 仅接受一个目标。git push 会写入所有 pushurl，不能只检查 fetch 的第一个 URL。
export async function checkOrigin(config: CloudConfig) {
  const repo = cloudRepoDir();
  const urls = await Promise.all([
    git(["remote", "get-url", "--all", "origin"], repo),
    git(["remote", "get-url", "--push", "--all", "origin"], repo),
  ]);
  if (urls.some(({ code, stdout }) => code !== 0 || stdout.trim() !== config.repoUrl)) {
    return `记忆工作区 ${repo} 的 origin 拉取或推送地址与配置不一致。请先备份并移走旧工作区后重试。`;
  }
}

type CloudFailure = { ok: false; message: string };
export type CloudBase = { ok: true; ref: string; remote: string; pending: boolean };
type CloudBranch = { ok: true; ref: string; remote: string; local: string };

/** 状态查询与同步均以当前分支在 origin 上的同名引用为准。 */
export async function cloudBranch(config: CloudConfig): Promise<CloudFailure | CloudBranch> {
  const dir = cloudRepoDir();
  const mismatch = await checkOrigin(config);
  if (mismatch) return { ok: false, message: mismatch };
  const [branch, head, heads] = await Promise.all([
    git(["symbolic-ref", "--quiet", "HEAD"], dir),
    git(["rev-parse", "--quiet", "--verify", "HEAD"], dir),
    git(["ls-remote", "--heads", "origin"], dir),
  ]);
  const ref = branch.stdout.trim();
  if (branch.code || !ref.startsWith("refs/heads/") || head.code > 1) {
    return { ok: false, message: "无法确定记忆工作区的当前分支。" };
  }
  if (heads.code) return { ok: false, message: `无法查询远端分支：${heads.stderr.trim()}` };
  const remote = heads.stdout.split(/\r?\n/).find((line) => line.endsWith(`\t${ref}`))?.split("\t")[0] ?? "";
  if (!remote && heads.stdout.trim()) return { ok: false, message: `云端没有与本地对应的分支 ${ref}。` };
  return { ok: true, ref, remote, local: head.stdout.trim() };
}

/** 以远端分支为基线。空仓库允许首次推送，分叉或访问失败时不覆盖工作区。 */
export async function cloudEnsureRepo(config: CloudConfig): Promise<CloudFailure | CloudBase> {
  const dir = cloudRepoDir();
  try {
    if ((await lstat(dir)).isSymbolicLink()) return { ok: false, message: "云端工作区不允许是链接。" };
    await readFile(join(dir, ".git", "HEAD"));
  } catch {
    const clone = await git(["clone", "--", config.repoUrl, CLOUD_DIR], getAgentDir());
    if (clone.code !== 0) {
      return { ok: false, message: `clone 失败：${clone.stderr.trim() || clone.stdout.trim()}` };
    }
  }
  const branch = await cloudBranch(config);
  if (!branch.ok) return branch;
  const { ref, remote } = branch;
  if (!remote || remote === branch.local) {
    return { ok: true, ref, remote, pending: branch.local !== remote };
  }
  const pull = await git(["pull", "--ff-only", "origin", ref], dir);
  if (pull.code) return { ok: false, message: `git pull 失败：${pull.stderr.trim() || pull.stdout.trim()}` };
  const revs = await git(["rev-parse", "HEAD", "FETCH_HEAD"], dir);
  const [local, fetched] = revs.stdout.trim().split(/\r?\n/);
  if (revs.code || !local || !fetched) return { ok: false, message: "无法核对本地与云端版本。" };
  return { ok: true, ref, remote: fetched, pending: local !== fetched };
}

/** Always read a specific commit. Ignore untracked and ignored files in the checkout. */
export async function readTree(ref: string, paths: string[]) {
  const blobs = new Map<string, string>();
  if (!ref) return blobs;
  const repo = cloudRepoDir();
  const tree = await git(["--literal-pathspecs", "ls-tree", "-rz", ref, "--", ...paths], repo);
  if (tree.code) throw new Error("读取云端目录失败：" + tree.stderr.trim());
  for (const entry of tree.stdout.split("\0").filter(Boolean)) {
    const match = /^100\d{3} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (!match || !paths.includes(match[2])) throw new Error("云端记忆路径必须为普通文件。");
    const content = await git(["cat-file", "blob", match[1]], repo);
    if (content.code) throw new Error("读取云端记忆失败：" + content.stderr.trim());
    blobs.set(match[2], content.stdout);
  }
  return blobs;
}

/** Publish exactly one reviewed commit whose only parent is the observed remote.
 * A previous failed upload may contain data the user subsequently cleared. Never
 * include that older version in Git history merely because its filenames match. */
async function verifiedCommit(base: CloudBase, uploads: Map<string, string>): Promise<string> {
  const repo = cloudRepoDir();
  const head = await git(["rev-list", "-1", "--parents", "HEAD"], repo);
  const [id, parent = "", ...more] = head.stdout.trim().split(/\s+/);
  if (head.code || !id || parent !== base.remote || more.length) {
    throw new Error(`存在当前记忆范围外的未推送历史，请先检查 ${repo}。`);
  }
  const changed = await git(["diff-tree", "--root", "--no-commit-id", "-r", "-z", "--no-renames", "--name-only", id], repo);
  const names = changed.stdout.split("\0").filter(Boolean);
  if (changed.code || !names.length || names.some((name) => !uploads.has(name))) {
    throw new Error(`存在当前记忆范围外的未推送提交，请先检查 ${repo}。`);
  }
  const staged = await readTree(id, [...uploads.keys()]);
  for (const [path, content] of uploads) {
    if (staged.get(path)?.replace(/\r\n/g, "\n") !== content.replace(/\r\n/g, "\n")) {
      throw new Error(`未推送版本与当前记忆不符，已停止推送 ${path}。请检查并备份 ${repo}。`);
    }
  }
  return id;
}

export async function publish(cwd: string, ensure: CloudBase, uploads: Map<string, string>, preflight: () => Promise<void>) {
  const repo = cloudRepoDir();
  const paths = [...uploads.keys()];
  for (const path of paths) {
    if (!await validExportPath(repo, path)) {
      return { ok: false, message: `同步目标 ${path} 含链接、类型不匹配或不可访问，已停止导出。` };
    }
  }
  if (paths.length) {
    const dirty = await git(["--literal-pathspecs", "status", "--porcelain", "--ignored", "--", ...paths], repo);
    if (dirty.code || dirty.stdout) return { ok: false, message: `导出目标已有未提交的文件，请先检查 ${repo}。` };
  }
  let changed = false;
  if (paths.length && !ensure.pending) {
    for (const [path, content] of uploads) await atomicWrite(join(repo, path), content);
    const add = await git(["--literal-pathspecs", "add", "--", ...paths], repo);
    if (add.code) return { ok: false, message: `git add 失败：${add.stderr.trim()}` };
    const diff = await git(["--literal-pathspecs", "diff", "--cached", "--quiet", "--", ...paths], repo);
    if (diff.code > 1) return { ok: false, message: `git diff 失败：${diff.stderr.trim()}` };
    changed = diff.code === 1;
  }
  if (changed) {
    const name = (await git(["config", "user.name"], repo)).stdout.trim() || "pi-memory-sync";
    const email = (await git(["config", "user.email"], repo)).stdout.trim() || "pi-memory-sync@local";
    const commit = await git(
      ["--literal-pathspecs", "-c", `user.name=${name}`, "-c", `user.email=${email}`,
        "commit", "--only", "-m", `sync memory: ${projectSlug(cwd)}`, "--", ...paths],
      repo,
    );
    if (commit.code) return { ok: false, message: `git commit 失败：${commit.stderr.trim() || commit.stdout.trim()}` };
  }
  if (!changed && !ensure.pending) return { ok: true, message: "云端已是最新，无需推送。" };
  const id = await verifiedCommit(ensure, uploads);
  await preflight();
  const push = await git(["push", "--no-follow-tags", "origin", `${id}:${ensure.ref}`], repo);
  if (push.code !== 0) {
    return { ok: false, message: `git push 失败：${push.stderr.trim() || push.stdout.trim()}\n（检查网络/凭据/代理，或手动在 ${repo} 推送）` };
  }
  return { ok: true, message: `已推送记忆到云端（${projectSlug(cwd)}）` };
}
