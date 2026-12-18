import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { mkdir, open, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hashText } from "./document.ts";
import { atomicWrite, changesPath, readText, writeText } from "./files.ts";
import { encodeEntries, entriesPath, loadEntries, matchingEntries, parseEntries, stateName, type EntryMeta, type MemorySnapshot } from "./entries.ts";

const HISTORY_SIZE = 20;
export const historyPath = (file: string) => join(dirname(file), "memory.history.json");
export const revisionOf = ({ text, entries }: MemorySnapshot): string => hashText(JSON.stringify([text, parseEntries(entries)]));

export async function readSnapshot(file: string): Promise<MemorySnapshot> {
  const [text, entries] = await Promise.all([readText(file), loadEntries(file)]);
  return { text, entries: matchingEntries(text, entries) };
}

interface Revision extends MemorySnapshot {
  revision: string;
  savedAt: string;
  reason: string;
}

export async function history(file: string): Promise<Revision[]> {
  const data = await readText(historyPath(file));
  if (!data) return [];
  let parsed;
  try { parsed = JSON.parse(data); }
  catch { throw new Error("记忆历史格式错误，已停止写入"); }
  if (parsed?.version !== 1 || !Array.isArray(parsed.history)) throw new Error("记忆历史格式错误");
  return parsed.history.map((v: Revision) => {
    if (typeof v?.text !== "string" || typeof v.reason !== "string" || !Number.isFinite(Date.parse(v.savedAt))
      || v.revision !== revisionOf(v)) throw new Error("历史版本校验失败，已停止写入");
    return { ...v, entries: parseEntries(v.entries) };
  });
}

export function findVersion(versions: Revision[], prefix?: string): Revision {
  const matches = prefix ? versions.filter((v) => v.revision.startsWith(prefix.toLowerCase())) : versions.slice(0, 1);
  if (matches.length !== 1 || prefix && !/^[0-9a-f]{6,64}$/i.test(prefix)) {
    throw new Error("找不到唯一历史版本，请先查看 /memory history。");
  }
  return matches[0];
}

/** Pi serializes edits inside one host. Exclusive creation also coordinates separate Pi processes. */
export async function withWriter<T>(file: string, action: () => Promise<T>): Promise<T> {
  return withFileMutationQueue(file, async () => {
    await mkdir(dirname(file), { recursive: true });
    const lock = file + ".lock";
    let handle;
    for (let i = 0; !handle; i++) {
      try { handle = await open(lock, "wx", 0o600); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        if (i >= 40) throw new Error(`写入锁被占用，请检查 ${lock} 对应的 Pi 进程。`);
        await delay(50);
      }
    }
    try {
      await handle.writeFile(String(process.pid));
      return await action();
    } finally {
      await handle.close();
      await rm(lock, { force: true });
    }
  });
}

function checkRevision(actual: string, expected?: string) {
  if (expected !== undefined && actual !== expected) throw new Error("记忆已发生变化，请重新读取后再操作。");
}

async function writeEntries(file: string, entries: MemorySnapshot["entries"]) {
  if (entries.length) await atomicWrite(entriesPath(file), encodeEntries(entries));
  else await rm(entriesPath(file), { force: true });
}

/** All user-visible writes except explicit purge pass through this boundary. */
export async function updateMemory(
  file: string, reason: string, change: (current: MemorySnapshot) => MemorySnapshot, expected?: string,
  options: { cache?: boolean } = {},
): Promise<{ revision: string; snapshot: MemorySnapshot; changed: boolean }> {
  return withWriter(file, async () => {
    const current = await readSnapshot(file);
    const base = revisionOf(current);
    checkRevision(base, expected);
    const next = change(current);
    if (!next.text.trim()) throw new Error("空内容不能替代记忆，请显式使用 clear。");
    const snapshot = { text: next.text, entries: matchingEntries(next.text, next.entries) };
    const revision = revisionOf(snapshot);
    if (revision === base) return { revision, snapshot, changed: false };
    if (current.text.trim()) {
      const versions = (await history(file)).filter((v) => v.revision !== base);
      const prior: Revision = { ...current, revision: base, savedAt: new Date().toISOString(), reason };
      await atomicWrite(historyPath(file), JSON.stringify({ version: 1, history: [prior, ...versions].slice(0, HISTORY_SIZE) }));
    }
    // Do not overwrite an edit made while the backup was being written.
    checkRevision(revisionOf(await readSnapshot(file)), base);
    const metadataChanged = JSON.stringify(current.entries) !== JSON.stringify(snapshot.entries);
    if (metadataChanged) await writeEntries(file, snapshot.entries);
    try {
      if (current.text !== snapshot.text) {
        if (options.cache === false) await atomicWrite(file, snapshot.text);
        else await writeText(file, snapshot.text);
      }
    } catch (error) {
      if (metadataChanged) await writeEntries(file, current.entries);
      throw error;
    }
    return { revision, snapshot, changed: true };
  });
}

/** Purge never snapshots the data being removed. Include raw metadata in the confirmation guard, even when corrupt. */
export async function purgeMemory(file: string, confirm: () => Promise<boolean>, project?: string): Promise<boolean> {
  const artifacts = [entriesPath(file), historyPath(file), ...(project ? [changesPath(project)] : [])];
  const fingerprint = async () => hashText(JSON.stringify(await Promise.all([file, ...artifacts].map(readText))));
  const expected = await fingerprint();
  if (!await confirm()) return false;
  await withWriter(file, async () => {
    checkRevision(await fingerprint(), expected);
    await writeText(file, "");
    for (const artifact of artifacts) await rm(artifact, { force: true });
  });
  return true;
}

function entryLabel(entry?: EntryMeta) {
  if (!entry) return "无记录";
  return [stateName[entry.state], entry.pinned ? "固定" : "", entry.supersedes ? "替代 " + entry.supersedes.slice(0, 12) : "",
    entry.verifiedAt ? "核实 " + entry.verifiedAt.slice(0, 10) : "", entry.source === "manual" ? "手动" : "模型"]
    .filter(Boolean).join(" · ");
}

/** Compact line-level preview; full originals remain available for exact restoration. */
export function snapshotDiff(before: MemorySnapshot, after: MemorySnapshot, budget = 2300): string {
  const a = before.text.split(/\r?\n/), b = after.text.split(/\r?\n/);
  let start = 0;
  while (start < a.length && a[start] === b[start]) start++;
  let end = 0;
  while (a.length - end > start && b.length - end > start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const lines: string[] = [];
  if (JSON.stringify(before.entries) !== JSON.stringify(after.entries)) {
    const aMeta = new Map(before.entries.map((e) => [e.id, e]));
    const bMeta = new Map(after.entries.map((e) => [e.id, e]));
    const changed = [...new Set([...aMeta.keys(), ...bMeta.keys()])].filter((id) =>
      JSON.stringify(aMeta.get(id)) !== JSON.stringify(bMeta.get(id)));
    lines.push(`条目元数据变化 ${changed.length} 条`);
    for (const id of changed.slice(0, 6)) {
      lines.push(`${id.slice(0, 12)}  ${entryLabel(aMeta.get(id))} → ${entryLabel(bMeta.get(id))}`);
    }
    if (changed.length > 6) lines.push("…（仅列前 6 条）");
  }
  if (a.length - end > start || b.length - end > start) {
    lines.push(`从第 ${start + 1} 行起`);
    // A long removed paragraph must not consume the preview for the replacement.
    const limit = Math.max(40, Math.floor((budget - lines.join("\n").length - 30) / 2));
    let offset = 0;
    const left = a[start] ?? "", right = b[start] ?? "";
    while (offset < left.length && left[offset] === right[offset]) offset++;
    offset = Math.max(0, offset - 36);
    const addSide = (source: string[], sign: string) => {
      if (source.length - end <= start) return;
      const raw = (offset ? "…" : "") + source.slice(start, source.length - end).join("\n").slice(offset);
      const text = raw.replaceAll("\n", "\n" + sign);
      const half = Math.floor((limit - 8) / 2);
      const preview = text.length > limit ? text.slice(0, half) + "\n…\n" + text.slice(-half) : text;
      lines.push(sign + preview);
    };
    addSide(a, "- ");
    addSide(b, "+ ");
  }
  const result = lines.join("\n") || "内容一致";
  return result.length <= budget ? result : result.slice(0, Math.max(0, budget - 12)) + "\n…（预览已截断）";
}
