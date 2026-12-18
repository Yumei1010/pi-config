import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadBases } from "./cloud-state.ts";
import { loadCloudConfig } from "./sync.ts";
import { hashText, parseMemory } from "./document.ts";
import { loadRagConfig } from "./embedding.ts";
import { localAssetsPresent } from "./local-encoder.ts";
import { listEntries, loadEntries, matchingEntries } from "./entries.ts";
import { readText, projectMemoryPath, globalMemoryPath } from "./files.ts";
import { loadIndex } from "./indexing.ts";
import { libraries } from "./libraries.ts";
import { history } from "./repository.ts";
import { databasePath, sourceId } from "./store.ts";

function repeated(keys: string[]) {
  return keys.length - new Set(keys).size;
}

/** Do not open a writable store or involve a network service during diagnosis. */
function checkDatabase(file: string) {
  const db = new DatabaseSync(databasePath(file), { readOnly: true });
  try {
    if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok" ||
        db.prepare("PRAGMA user_version").get()?.user_version !== 1 ||
        db.prepare("PRAGMA foreign_key_check").get()) throw new Error("SQLite");
    db.prepare("SELECT id FROM chunks LIMIT 1").get();
    db.prepare("SELECT chunk_id FROM embeddings LIMIT 1").get();
    return !!db.prepare("SELECT id FROM sources WHERE id=?").get(sourceId(file));
  } finally { db.close(); }
}

async function diagnose(file: string) {
  const issues: string[] = [];
  const text = await readText(file);
  const duplicateSections = repeated(parseMemory(text).sections.map((s) => s.key));
  if (duplicateSections) issues.push(`重复章节 ${duplicateSections} 个`);
  const all = listEntries({ text, entries: [] });
  const duplicateItems = repeated(all.map((e) => e.id));
  if (duplicateItems) issues.push(`重复条目 ${duplicateItems} 条，需消除歧义后按 ID 操作`);
  if (existsSync(file + ".lock")) issues.push("存在写入锁，若长期不释放请检查对应 Pi 进程");
  try {
    const saved = await loadEntries(file);
    const entries = matchingEntries(text, saved);
    if (entries.length < saved.length) issues.push(`有 ${saved.length - entries.length} 条元数据与原文不再匹配`);
    const ids = listEntries({ text, entries }).map((entry) => entry.id);
    if (repeated(ids) > duplicateItems) issues.push("存在重复的逻辑 ID");
    const live = new Set(ids);
    if (entries.some((e) => e.supersedes && !live.has(e.supersedes))) issues.push("替代关系指向已移除的条目");
    const stale = entries.filter((e) => e.state === "active" && Date.now() - Date.parse(e.verifiedAt ?? e.updatedAt) > 90 * 86400000);
    if (stale.length) issues.push(`${stale.length} 条有效记忆超过 90 天未更新或核实，可用 verify 标记`);
  } catch { issues.push("条目元数据损坏，请检查 memory.entries.json"); }
  try { await history(file); }
  catch { issues.push("记忆历史校验失败，请检查 memory.history.json"); }
  if (existsSync(join(dirname(file), "memory.index.json"))) {
    const index = await loadIndex(file);
    if (!index || index.sourceHash !== hashText(text)) issues.push("关键词索引损坏或已过期，可运行 /memory index");
  }
  if (existsSync(databasePath(file))) {
    try {
      if (!checkDatabase(file) || !text.trim()) issues.push("SQLite 缓存与当前来源不符");
    } catch { issues.push("SQLite 缓存不可用，可运行 /memory rag rebuild"); }
  }
  return { count: all.length, issues };
}

export async function doctor(cwd: string) {
  const { files, issues } = await libraries(cwd);
  const lines = ["本机记忆检查（只读）"];
  for (const { file, scope } of [
    { file: projectMemoryPath(cwd), scope: "项目" }, { file: globalMemoryPath(), scope: "全局" }, ...files,
  ]) {
    try {
      const result = await diagnose(file);
      lines.push(`${scope} · ${result.count} 条`);
      issues.push(...result.issues.map((msg) => `${scope} · ${msg}`));
    } catch { issues.push(scope + " · 无法读取原文"); }
  }
  try {
    const rag = await loadRagConfig();
    if (rag?.mode === "local" && !await localAssetsPresent(rag.modelDir)) {
      issues.push("本地模型文件缺失或大小异常，请运行 npm run setup:memory-local 或检查 modelDir");
    }
  } catch { issues.push("索引配置有误，请检查 memory-rag.json"); }
  try { await loadBases(); } catch { issues.push("云同步基线损坏，请检查 memory-cloud-state.json"); }
  const config = await loadCloudConfig();
  if (!config && existsSync(join(getAgentDir(), "memory-cloud.json"))) issues.push("云同步配置损坏，请检查 memory-cloud.json");
  if (existsSync(join(getAgentDir(), "memory-cloud.lock"))) issues.push("云同步工作区存在写入锁");
  if (config) lines.push("云同步已配置，运行 /memory cloud conflicts 检查远端差异。");
  return [...lines, issues.length ? `发现 ${issues.length} 项需检查` : "未发现异常。", ...issues.map((s) => "- " + s)].join("\n");
}
