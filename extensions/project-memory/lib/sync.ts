import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWrite, globalMemoryPath, projectMemoryPath } from "./files.ts";
import { decodeEntries, encodeEntries, matchingEntries } from "./entries.ts";
import { readSnapshot, revisionOf, snapshotDiff, updateMemory, withWriter } from "./repository.ts";
import { baseKey, classify, loadBases, portableRevision, saveBases, stateLabel } from "./cloud-state.ts";
import { checkOrigin, cloudBranch, cloudEnsureRepo, cloudRepoDir, projectSlug, publish, readTree, type CloudConfig } from "./cloud-git.ts";

const cloudConfigPath = () => join(getAgentDir(), "memory-cloud.json");
const redact = (s: string) => s.replace(/(https?:\/\/)[^/\s]+@/gi, "$1***@");

export async function loadCloudConfig(): Promise<CloudConfig | null> {
  try {
    const raw = await readFile(cloudConfigPath(), "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.repoUrl === "string" && parsed.repoUrl) {
      return { repoUrl: parsed.repoUrl, autoSync: parsed.autoSync === true };
    }
  } catch { /* ignore */ }
  return null;
}

export async function saveCloudConfig(config: CloudConfig): Promise<void> {
  await atomicWrite(cloudConfigPath(), JSON.stringify(config, null, 2));
}

function memoryFiles(cwd: string) {
  const project = `projects/${projectSlug(cwd)}/memory`;
  return [
    { scope: "global", source: globalMemoryPath(), path: "global.md", metadata: "global.entries.json" },
    { scope: "project", source: projectMemoryPath(cwd), path: project + ".md", metadata: project + ".entries.json" },
  ] as const;
}

/** Cheap local check before starting any git process on agent_settled. */
export async function needsAutoPush(cwd: string) {
  const config = await loadCloudConfig();
  if (!config?.autoSync) return false;
  const bases = await loadBases();
  const head = await readFile(join(cloudRepoDir(), ".git", "HEAD"), "utf8").catch(() => "");
  const ref = /^ref: (refs\/heads\/[^\r\n]+)/.exec(head)?.[1];
  for (const { source, path } of memoryFiles(cwd)) {
    const local = await readSnapshot(source);
    if (local.text.trim() && (!ref || portableRevision(local) !== bases[baseKey(config.repoUrl, ref, source, path)])) return true;
  }
  return false;
}

type Result = { ok: boolean; message: string };
type Confirm = (preview: string) => Promise<boolean>;

async function inspect(cwd: string) {
  const config = await loadCloudConfig();
  if (!config) throw new Error("未配置云端仓库。先运行 /memory cloud set <仓库URL>");
  const base = await cloudEnsureRepo(config);
  if (!base.ok) throw new Error(base.message);
  const files = memoryFiles(cwd);
  const bases = await loadBases();
  const blobs = await readTree(base.remote, files.flatMap((f) => [f.path, f.metadata]));
  const items = await Promise.all(files.map(async (file) => {
    const key = baseKey(config.repoUrl, base.ref, file.source, file.path);
    const text = blobs.get(file.path) ?? "";
    const entries = decodeEntries(blobs.get(file.metadata) ?? "");
    const remote = { text, entries: matchingEntries(text, entries) };
    const local = await readSnapshot(file.source);
    const state = classify(local, remote, bases[key]);
    return { ...file, local, remote, key, state, hasMetadata: blobs.has(file.metadata) };
  }));
  return { config, base, bases, items };
}

type Plan = Awaited<ReturnType<typeof inspect>>;
type Item = Plan["items"][number];
const conflict = (i: Item) => i.state === "conflict" || i.state === "unknown" || i.state === "removed";
const describe = (i: Item) => `${i.scope} · ${stateLabel[i.state]}\n${snapshotDiff(i.local, i.remote, 1300)}`;

async function run(cwd: string, fn: (plan: Plan) => Promise<Result>): Promise<Result> {
  try {
    const result = await withWriter(cloudRepoDir(), async () => fn(await inspect(cwd)));
    return { ...result, message: redact(result.message) };
  } catch (error) {
    return { ok: false, message: redact(error instanceof Error ? error.message : "同步失败") };
  }
}

async function transfer(cwd: string, plan: Plan, direction: "push" | "pull", choice?: Item): Promise<Result> {
  const { base, items, bases } = plan;
  const pulling = direction === "pull";
  if (pulling && base.pending) throw new Error("记忆工作区有未推送提交，请先检查或重试推送。");
  const pending = choice ? [choice] : items.filter(conflict);
  if (!choice && pending.length) {
    throw new Error(`同步冲突，已保留两端版本（${pending.map((i) => i.scope).join("、")}）。请先查看 /memory cloud conflicts，再用 /memory cloud resolve <project|global> <local|remote> 选择版本。`);
  }
  const selected = choice ? [choice] : items.filter((i) => i.state === (pulling ? "remote" : "local"));
  const kept = choice ? [] : items.filter((i) => i.state === (pulling ? "local" : "remote"));
  for (const item of selected) {
    if (!(pulling ? item.remote : item.local).text.trim()) throw new Error("所选版本为空，不能覆盖另一端。");
    if (revisionOf(await readSnapshot(item.source)) !== revisionOf(item.local)) {
      throw new Error("本地记忆已变化，请重新检查差异。");
    }
  }
  let message: string;
  if (pulling) {
    for (const item of selected) {
      await updateMemory(item.source, "云端拉取", () => item.remote, revisionOf(item.local));
      bases[item.key] = portableRevision(item.remote);
    }
    message = selected.length ? `已从云端恢复记忆（${selected.length} 份）` : "云端没有可恢复的更新。";
  } else {
    const uploads = new Map<string, string>();
    for (const item of selected) {
      uploads.set(item.path, item.local.text);
      if (item.hasMetadata || item.local.entries.length) uploads.set(item.metadata, encodeEntries(item.local.entries));
    }
    const result = await publish(cwd, base, uploads, async () => {
      const config = await loadCloudConfig();
      if (config?.repoUrl !== plan.config.repoUrl || await checkOrigin(config)) throw new Error("云端地址已变化，已停止推送。");
      for (const item of selected) {
        if (revisionOf(await readSnapshot(item.source)) !== revisionOf(item.local)) throw new Error("推送前本地记忆已变化，已停止推送。");
      }
    });
    if (!result.ok) return result;
    message = result.message;
    for (const item of selected) bases[item.key] = portableRevision(item.local);
  }
  for (const item of items) {
    if (item.state === "equal" && item.local.text.trim()) bases[item.key] = portableRevision(item.local);
  }
  await saveBases(bases);
  if (kept.length) {
    message += `\n已跳过 ${kept.map((i) => i.scope).join("、")}（${stateLabel[kept[0].state]}），可执行 /memory cloud ${pulling ? "push" : "pull"}。`;
  }
  return { ok: true, message };
}

export function cloudPush(cwd: string) {
  return run(cwd, (plan) => transfer(cwd, plan, "push"));
}

export function cloudPull(cwd: string) {
  return run(cwd, (plan) => transfer(cwd, plan, "pull"));
}

export function cloudDiff(cwd: string, conflictsOnly = false) {
  return run(cwd, async ({ items }) => {
    const rows = items.filter((i) => conflictsOnly ? conflict(i) : i.state !== "equal");
    return { ok: true, message: rows.length ? ["− 本地 / + 云端", ...rows.map(describe)].join("\n") :
      conflictsOnly ? "没有同步冲突。" : "本地与云端一致。" };
  });
}

export async function cloudResolve(cwd: string, scope: string, choice: string, confirm: Confirm): Promise<Result> {
  if (!["project", "global"].includes(scope) || !["local", "remote"].includes(choice)) {
    return { ok: false, message: "用法 /memory cloud resolve <project|global> <local|remote>" };
  }
  let expected = "";
  let preview = "";
  const signature = (i: Item) => [i.key, i.state, revisionOf(i.local), revisionOf(i.remote)].join(":");
  const check = await run(cwd, async ({ items }) => {
    const item = items.find((i) => i.scope === scope)!;
    if (!conflict(item)) throw new Error("该范围没有冲突，请使用 push 或 pull。");
    expected = signature(item);
    preview = `采用${choice === "local" ? "本地版本更新云端" : "云端版本更新本地"}？\n− 本地 / + 云端\n${describe(item)}`;
    return { ok: true, message: "" };
  });
  if (!check.ok) return check;
  // Never hold the repository lock while the user reviews the preview.
  if (!await confirm(preview)) return { ok: false, message: "已取消，未修改记忆。" };
  return run(cwd, (plan) => {
    const item = plan.items.find((i) => i.scope === scope)!;
    if (expected !== signature(item)) throw new Error("确认期间版本已变化，请重新查看冲突。");
    return transfer(cwd, plan, choice === "local" ? "push" : "pull", item);
  });
}

export async function cloudStatus(cwd: string): Promise<string> {
  const config = await loadCloudConfig();
  if (!config) return "未配置云端记忆仓库。运行 /memory cloud set <私有仓库URL> 开启。";
  const repo = cloudRepoDir();
  const summary = `云端仓库：${redact(config.repoUrl)}\n本地工作区：${repo}\n自动推送：${config.autoSync ? "开" : "关"}`;
  try {
    await readFile(join(repo, ".git", "HEAD"));
  } catch {
    return `${summary}\n尚未克隆或无法读取工作区。`;
  }
  const branch = await cloudBranch(config);
  if (!branch.ok) return redact(branch.message);
  return `${summary}\n同步分支：${branch.ref.slice("refs/heads/".length)}\n本地提交：${branch.local.slice(0, 7) || "无"} / 远端提交：${branch.remote.slice(0, 7) || "无"}`;
}
