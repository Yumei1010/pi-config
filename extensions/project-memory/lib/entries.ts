import { dirname, join } from "node:path";
import { extractChunks } from "./chunker.ts";
import { hashText } from "./document.ts";
import { readText } from "./files.ts";

export const ENTRY_STATES = ["active", "completed", "superseded", "archived"] as const;
export type EntryState = typeof ENTRY_STATES[number];
export const stateName: Record<EntryState, string> = {
  active: "有效", completed: "已完成", superseded: "已替代", archived: "已归档",
};

/** The logical ID survives an explicit edit. parentId identifies the current Markdown body. */
export interface EntryMeta {
  id: string;
  parentId: string;
  state: EntryState;
  pinned: boolean;
  createdAt: string;
  updatedAt: string;
  verifiedAt?: string;
  supersedes?: string;
  source: "manual" | "model";
}

export interface MemorySnapshot {
  text: string;
  entries: EntryMeta[];
}

export const entriesPath = (file: string) => join(dirname(file), "memory.entries.json");
const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const date = (value: unknown): value is string => typeof value === "string" && value.length <= 32 && Number.isFinite(Date.parse(value));

/** Read only known fields. Arbitrary local fields never travel to another device. */
export function parseEntries(value: unknown): EntryMeta[] {
  if (!Array.isArray(value)) throw new Error("条目元数据格式错误");
  const seen = new Set<string>(), parents = new Set<string>();
  return value.map((m) => {
    if (!m || !digest(m.id) || !digest(m.parentId) || seen.has(m.id) || parents.has(m.parentId)
      || !ENTRY_STATES.includes(m.state) || typeof m.pinned !== "boolean" || (m.pinned && m.state !== "active") ||
      !date(m.createdAt) || !date(m.updatedAt) || m.supersedes === m.id
      || (m.source !== "manual" && m.source !== "model")
      || (m.verifiedAt !== undefined && !date(m.verifiedAt)) || (m.supersedes !== undefined && !digest(m.supersedes))) {
      throw new Error("条目元数据损坏或存在重复 ID，运行 /memory doctor 检查");
    }
    seen.add(m.id);
    parents.add(m.parentId);
    return {
      id: m.id, parentId: m.parentId, state: m.state, pinned: m.pinned, createdAt: m.createdAt,
      updatedAt: m.updatedAt, verifiedAt: m.verifiedAt, supersedes: m.supersedes, source: m.source,
    };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export function decodeEntries(json: string): EntryMeta[] {
  if (!json.trim()) return [];
  let parsed;
  try { parsed = JSON.parse(json); }
  catch { throw new Error("条目元数据损坏，请运行 /memory doctor 检查。"); }
  if (parsed?.version !== 1) throw new Error("无法读取条目元数据版本");
  return parseEntries(parsed.entries);
}

export const encodeEntries = (entries: EntryMeta[]) => JSON.stringify({ version: 1, entries: parseEntries(entries) }, null, 2) + "\n";
export const loadEntries = async (file: string) => decodeEntries(await readText(entriesPath(file)));

export function matchingEntries(text: string, entries: EntryMeta[]): EntryMeta[] {
  if (!entries.length) return [];
  const live = new Set(extractChunks(text, Infinity).map((e) => e.parentId));
  return parseEntries(entries.filter((e) => live.has(e.parentId)));
}

/** Carry existing identities across appends and rewrites. An edited item keeps its old ID,
 * so re-adding the old text must allocate a different ID even though the content hash matches. */
export function modelEdit(current: MemorySnapshot, text: string): MemorySnapshot {
  if (text === current.text) return current;
  const existing = new Set(extractChunks(current.text, Infinity).map((e) => e.parentId));
  const chunks = extractChunks(text, Infinity);
  const live = new Set(chunks.map((e) => e.parentId));
  if (current.entries.some((entry) => entry.pinned && !live.has(entry.parentId))) {
    throw new Error("整体改写会移除固定条目，请保留其原文，或先使用 /memory unpin。");
  }
  const entries = current.entries.filter((entry) => live.has(entry.parentId));
  const ids = new Set(entries.map((e) => e.id));
  const now = new Date().toISOString();
  for (const { parentId, section } of chunks) {
    if (existing.has(parentId)) continue;
    existing.add(parentId);
    let id = parentId;
    while (ids.has(id)) id = hashText("entry:" + id);
    ids.add(id);
    entries.push({ id, parentId, state: section === "completed" ? "completed" : "active", pinned: false,
      createdAt: now, updatedAt: now, source: "model" });
  }
  return { text, entries: parseEntries(entries) };
}

export function listEntries({ text, entries }: MemorySnapshot) {
  const byParent = new Map(entries.map((e) => [e.parentId, e]));
  return extractChunks(text, Infinity).map((chunk) => {
    const meta = byParent.get(chunk.parentId);
    return { ...chunk, id: meta?.id ?? chunk.parentId, meta };
  });
}

export type EntryAction = "pin" | "unpin" | "archive" | "activate" | "done" | "verify" | "supersede" | "edit";

export function changeEntry(snapshot: MemorySnapshot, action: EntryAction, prefix: string, arg = "", source: EntryMeta["source"] = "manual"): MemorySnapshot {
  const all = listEntries(snapshot);
  const find = (value: string) => {
    const matches = /^[a-f0-9]{6,64}$/i.test(value) ? all.filter((e) => e.id.startsWith(value.toLowerCase())) : [];
    if (matches.length !== 1) throw new Error("找不到唯一条目，请用 /memory entries 查看 ID 和重复项。");
    return matches[0];
  };
  const entry = find(prefix);
  const now = new Date().toISOString();
  const entries = new Map(snapshot.entries.map((m) => [m.id, { ...m }]));
  const mark = (target: typeof entry): EntryMeta => {
    const meta: EntryMeta = entries.get(target.id) ?? {
      id: target.id, parentId: target.parentId, state: "active", pinned: false, createdAt: now, updatedAt: now, source,
    };
    meta.updatedAt = now;
    entries.set(meta.id, meta);
    return meta;
  };
  const meta = mark(entry);
  let { text } = snapshot;
  switch (action) {
    case "pin":
      if (meta.state !== "active") throw new Error("只能固定有效条目，请先恢复为有效状态。");
      meta.pinned = true;
      break;
    case "unpin": meta.pinned = false; break;
    case "verify": meta.verifiedAt = now; break;
    case "archive": meta.state = "archived"; meta.pinned = false; break;
    case "done": meta.state = "completed"; meta.pinned = false; break;
    case "activate":
      meta.state = "active";
      for (const item of entries.values()) if (item.supersedes === entry.id) delete item.supersedes;
      break;
    case "supersede": {
      const replacement = find(arg);
      if (entry.id === replacement.id || replacement.meta?.state && replacement.meta.state !== "active"
        || replacement.meta?.supersedes || meta.state === "superseded") {
        throw new Error("需要另一条有效且尚未替代其它条目的记忆。");
      }
      const next = mark(replacement);
      next.supersedes = entry.id;
      next.pinned ||= meta.pinned;
      meta.state = "superseded";
      meta.pinned = false;
      break;
    }
    case "edit": {
      if (!arg.trim() || /[\r\n]/.test(arg) || entry.lineStart !== entry.lineEnd) {
        throw new Error("edit 仅支持单行条目，请保留多行 Markdown 结构。");
      }
      const lines = text.split(/\r?\n/);
      const bullet = /^(?:[-*+]\s+|\d+[.)]\s+)/.exec(lines[entry.lineStart - 1])?.[0] ?? "";
      lines[entry.lineStart - 1] = bullet + arg.trim();
      text = lines.join(text.includes("\r\n") ? "\r\n" : "\n");
      const next = extractChunks(text, Infinity);
      const changed = next.find((e) => e.lineStart === entry.lineStart);
      if (!changed || changed.section !== entry.section || next.length !== all.length ||
        next.some((e) => e !== changed && e.parentId === changed.parentId)) {
        throw new Error("修改会破坏 Markdown 结构或产生重复条目。");
      }
      meta.parentId = changed.parentId;
      meta.source = source;
      delete meta.verifiedAt;
      break;
    }
  }
  return { text, entries: parseEntries([...entries.values()]) };
}
