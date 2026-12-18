import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { readText, writeText, globalMemoryPath, projectMemoryPath } from "./files.ts";
const CLOUD_CONFIG_FILE = "memory-cloud.json";
const CLOUD_DIR = "memory-cloud";
interface CloudConfig { repoUrl: string; autoSync: boolean; }
function cloudConfigPath(): string {
  return join(getAgentDir(), CLOUD_CONFIG_FILE);
}

function cloudRepoDir(): string {
  return join(getAgentDir(), CLOUD_DIR);
}

export async function loadCloudConfig(): Promise<CloudConfig | null> {
  try {
    const raw = await readFile(cloudConfigPath(), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.repoUrl === "string" && parsed.repoUrl) {
      return { repoUrl: parsed.repoUrl, autoSync: !!parsed.autoSync };
    }
  } catch { /* ignore */ }
  return null;
}

export async function saveCloudConfig(config: CloudConfig): Promise<void> {
  await writeText(cloudConfigPath(), JSON.stringify(config, null, 2));
}

/** 执行 git 命令，返回退出码与输出 */
async function git(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, maxBuffer: 10 * 1024 * 1024, timeout: 120_000 },
      (err, stdout, stderr) => {
        const rawCode = (err as { code?: unknown } | null)?.code;
        // rev-parse 和 diff 用状态码 1 表示正常查询结果，启动失败、超时须另行区分。
        resolve({ code: err ? (typeof rawCode === "number" ? rawCode : 128) : 0, stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

/** 项目标识：目录名（云端 projects/ 下的子目录名） */
function projectSlug(cwd: string): string {
  return basename(cwd) || "root";
}

function memoryFiles(cwd: string) {
  return [
    { source: globalMemoryPath(), path: "global.md" },
    { source: projectMemoryPath(cwd), path: `projects/${projectSlug(cwd)}/memory.md` },
  ];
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
async function checkOrigin(config: CloudConfig) {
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
type CloudBase = { ok: true; ref: string; remote: string; pending: boolean };
type CloudBranch = { ok: true; ref: string; remote: string; local: string };

/** 状态查询与同步均以当前分支在 origin 上的同名引用为准。 */
async function cloudBranch(config: CloudConfig): Promise<CloudFailure | CloudBranch> {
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
async function cloudEnsureRepo(config: CloudConfig): Promise<CloudFailure | CloudBase> {
  const dir = cloudRepoDir();
  try {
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

/** push：本地记忆 → 云端仓库（本机为准，先 pull 基线再覆盖） */
export async function cloudPush(cwd: string): Promise<{ ok: boolean; message: string }> {
  const config = await loadCloudConfig();
  if (!config) return { ok: false, message: "未配置云端仓库。先运行 /memory cloud set <仓库URL>" };

  const ensure = await cloudEnsureRepo(config);
  if (!ensure.ok) return ensure;
  const repo = cloudRepoDir();

  const files = memoryFiles(cwd);
  if (ensure.pending) {
    // 推送失败后工作区可能已干净。仅重试当前同步范围内的提交。
    const range = ensure.remote ? `${ensure.remote}..HEAD` : "HEAD";
    const unrelated = await git(["log", "-1", "-m", "--full-history", "--format=%H", range, "--",
      ...files.map(({ path }) => `:(exclude,literal)${path}`)], repo);
    if (unrelated.code || unrelated.stdout.trim()) {
      return { ok: false, message: `存在当前记忆范围外的未推送提交，请先检查 ${repo}。` };
    }
  }
  const uploads = [];
  for (const { source, path } of files) {
    const content = await readText(source);
    if (!content.trim()) continue; // 空记忆不上传
    if (!await validExportPath(repo, path)) {
      return { ok: false, message: `同步目标 ${path} 含链接、类型不匹配或不可访问，已停止导出。` };
    }
    uploads.push({ path, content });
  }
  for (const { path, content } of uploads) {
    const dst = join(repo, path);
    await mkdir(dirname(dst), { recursive: true });
    // Export plain source only: writeText(memory.md) also creates a local SQLite cache.
    await writeFile(dst, content, "utf-8");
  }

  let changed = false;
  const paths = uploads.map(({ path }) => path);
  if (paths.length) {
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
  const push = await git(["push", "--no-follow-tags", "origin", `HEAD:${ensure.ref}`], repo);
  if (push.code !== 0) {
    return { ok: false, message: `git push 失败：${push.stderr.trim() || push.stdout.trim()}\n（检查网络/凭据/代理，或手动在 ${repo} 推送）` };
  }
  return { ok: true, message: `已推送记忆到云端（${projectSlug(cwd)}）` };
}

/** pull：云端 → 本地记忆（云端为准，覆盖本地） */
export async function cloudPull(cwd: string): Promise<{ ok: boolean; message: string }> {
  const config = await loadCloudConfig();
  if (!config) return { ok: false, message: "未配置云端仓库。先运行 /memory cloud set <仓库URL>" };

  const ensure = await cloudEnsureRepo(config);
  if (!ensure.ok) return ensure;
  const repo = cloudRepoDir();

  if (ensure.pending) return { ok: false, message: "记忆工作区有未推送提交，请先检查或重试推送。" };
  const files = memoryFiles(cwd);
  // 按远端提交读取，避免把工作区残留文件（包括被 .gitignore 隐藏的文件）当成云端记忆。
  if (!ensure.remote) return { ok: true, message: "云端没有可恢复的记忆" };
  const tree = await git(["--literal-pathspecs", "ls-tree", "-rz", ensure.remote, "--", ...files.map(({ path }) => path)], repo);
  if (tree.code) return { ok: false, message: `读取云端目录失败：${tree.stderr.trim()}` };
  const restores = [];
  for (const entry of tree.stdout.split("\0")) {
    const match = /^100\d{3} blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
    if (!match) continue;
    const file = files.find(({ path }) => path === match[2]);
    if (!file) continue;
    const content = await git(["cat-file", "blob", match[1]], repo);
    if (content.code) return { ok: false, message: `读取云端记忆失败：${content.stderr.trim()}` };
    if (content.stdout.trim()) restores.push({ source: file.source, content: content.stdout });
  }
  for (const { source, content } of restores) await writeText(source, content);
  return { ok: true, message: restores.length ? `已从云端恢复记忆（${restores.length} 份）` : "云端没有可恢复的记忆" };
}

export async function cloudStatus(cwd: string): Promise<string> {
  const config = await loadCloudConfig();
  if (!config) return "未配置云端记忆仓库。运行 /memory cloud set <私有仓库URL> 开启。";
  const repo = cloudRepoDir();
  const summary = `云端仓库：${config.repoUrl}\n本地工作区：${repo}\n自动推送：${config.autoSync ? "开" : "关"}`;
  try {
    await readFile(join(repo, ".git", "HEAD"));
  } catch {
    return `${summary}\n尚未克隆或无法读取工作区。`;
  }
  const branch = await cloudBranch(config);
  if (!branch.ok) return branch.message;
  return `${summary}\n同步分支：${branch.ref.slice("refs/heads/".length)}\n本地提交：${branch.local.slice(0, 7) || "无"} / 远端提交：${branch.remote.slice(0, 7) || "无"}`;
}
