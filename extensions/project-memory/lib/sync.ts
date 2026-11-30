import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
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
        resolve({ code: err ? (typeof rawCode === "number" ? rawCode : 1) : 0, stdout: stdout || "", stderr: stderr || "" });
      },
    );
  });
}

/** 项目标识：目录名（云端 projects/ 下的子目录名） */
function projectSlug(cwd: string): string {
  return basename(cwd) || "root";
}

/** 云端仓库 → 本地记忆的映射（push: 本地→云端；pull: 云端→本地） */
async function cloudEnsureRepo(config: CloudConfig): Promise<{ ok: boolean; message: string }> {
  const dir = cloudRepoDir();
  try {
    await readFile(join(dir, ".git", "HEAD"));
    // 已存在：尝试拉取最新（失败不阻塞，留待 push 前再试）
    const pull = await git(["pull", "--ff-only"], dir);
    if (pull.code !== 0 && !/Already up to date|up to date/i.test(pull.stdout + pull.stderr)) {
      return { ok: true, message: "仓库已存在（pull 未完全成功，push 时重试）" };
    }
    return { ok: true, message: "" };
  } catch {
    // 不存在：clone
    const parent = join(getAgentDir());
    const clone = await git(["clone", config.repoUrl, CLOUD_DIR], parent);
    if (clone.code !== 0) {
      return { ok: false, message: `clone 失败：${clone.stderr.trim() || clone.stdout.trim()}` };
    }
    return { ok: true, message: "" };
  }
}

/** push：本地记忆 → 云端仓库（本机为准，先 pull 基线再覆盖） */
export async function cloudPush(cwd: string): Promise<{ ok: boolean; message: string }> {
  const config = await loadCloudConfig();
  if (!config) return { ok: false, message: "未配置云端仓库。先运行 /memory cloud set <仓库URL>" };

  const ensure = await cloudEnsureRepo(config);
  if (!ensure.ok) return ensure;
  const repo = cloudRepoDir();

  // 再次 pull 确保基线最新（容错）
  await git(["pull", "--ff-only"], repo);

  // 复制：全局记忆 + 当前项目记忆
  const pairs: Array<[string, string]> = [
    [globalMemoryPath(), join(repo, "global.md")],
    [projectMemoryPath(cwd), join(repo, "projects", projectSlug(cwd), "memory.md")],
  ];
  for (const [src, dst] of pairs) {
    const content = await readText(src);
    if (!content.trim()) continue; // 空记忆不上传
    await mkdir(join(dst, ".."), { recursive: true });
    // Export plain source only: writeText(memory.md) also creates a local SQLite cache.
    await writeFile(dst, content, "utf-8");
  }

  const status = await git(["status", "--porcelain"], repo);
  if (status.code === 0 && !status.stdout.trim()) {
    return { ok: true, message: "云端已是最新，无需推送。" };
  }

  // commit 身份：优先 git 全局/仓库级，兜底默认
  const nameRes = await git(["config", "user.name"], repo);
  const emailRes = await git(["config", "user.email"], repo);
  const name = nameRes.stdout.trim() || "pi-memory-sync";
  const email = emailRes.stdout.trim() || "pi-memory-sync@local";

  const add = await git(["add", "-A"], repo);
  if (add.code !== 0) return { ok: false, message: `git add 失败：${add.stderr.trim()}` };
  const commit = await git(
    ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "commit", "-m", `sync memory: ${projectSlug(cwd)}`],
    repo,
  );
  if (commit.code !== 0) return { ok: false, message: `git commit 失败：${commit.stderr.trim() || commit.stdout.trim()}` };
  const push = await git(["push"], repo);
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

  const pull = await git(["pull", "--ff-only"], repo);
  if (pull.code !== 0 && !/Already up to date|up to date/i.test(pull.stdout + pull.stderr)) {
    return { ok: false, message: `git pull 失败：${pull.stderr.trim() || pull.stdout.trim()}` };
  }

  const pairs: Array<[string, string]> = [
    [join(repo, "global.md"), globalMemoryPath()],
    [join(repo, "projects", projectSlug(cwd), "memory.md"), projectMemoryPath(cwd)],
  ];
  let restored = 0;
  for (const [src, dst] of pairs) {
    const content = await readText(src);
    if (!content.trim()) continue;
    await mkdir(join(dst, ".."), { recursive: true });
    await writeText(dst, content);
    restored++;
  }
  return { ok: true, message: restored > 0 ? `已从云端恢复记忆（全局 + ${projectSlug(cwd)}）` : "云端没有可恢复的记忆" };
}

export async function cloudStatus(cwd: string): Promise<string> {
  const config = await loadCloudConfig();
  if (!config) return "未配置云端记忆仓库。运行 /memory cloud set <私有仓库URL> 开启。";
  const repo = cloudRepoDir();
  let local = "?", remote = "?";
  try {
    await readFile(join(repo, ".git", "HEAD"));
    const rev = await git(["rev-parse", "--short", "HEAD"], repo);
    local = rev.stdout.trim() || "?";
    const remoteRev = await git(["ls-remote", "origin", "HEAD"], repo);
    remote = remoteRev.stdout.split(/\s+/)[0]?.slice(0, 7) || "?";
  } catch { /* not cloned */ }
  return `云端仓库：${config.repoUrl}\n本地工作区：${repo}\n自动推送：${config.autoSync ? "开" : "关"}\n本地 HEAD：${local} / 远端 HEAD：${remote}`;
}
