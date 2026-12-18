import { withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { dirname, join } from "node:path";
import { existsSync } from "node:fs";
import { hashText, normalizeBullet } from "./document.ts";
import { extractChunks } from "./chunker.ts";
import { syncSource } from "./store.ts";
import { withWriter } from "./repository.ts";
import { readText, writeText, globalMemoryPath, projectMemoryPath } from "./files.ts";
import { validateSlices } from "./semantic-slices.ts";
import type { SemanticSlice } from "./semantic-slices.ts";
const INDEX_FILE = "memory.index.json";
const INDEX_VERSION = 5;
export type MemoryScope = "project" | "global" | `library:${string}`;
export interface IndexedChunk {
  id: string;
  section: string;
  text: string;
  /** LLM 生成的关键词（语义索引，提升召回） */
  kw: string[];
  /** LLM 生成的一句话摘要 */
  summary: string;
  /** 章节内位置：越小越新（append 把新条目插在章节开头） */
  order: number;
  enriched: boolean;
  parentId: string;
  lineStart: number;
  lineEnd: number;
  sourcePath: string;
  baseId?: string;
}

export interface MemoryIndex {
  version: number;
  scope: MemoryScope;
  sourcePath: string;
  sourceHash: string;
  enrichedBy?: string;
  updatedAt: number;
  chunks: IndexedChunk[];
  slicePlans?: Record<string, SemanticSlice[]>;
}

function indexFilePath(memoryFile: string): string {
  return join(dirname(memoryFile), INDEX_FILE);
}

/** 根据当前 Markdown 重建索引；已有的关键词/摘要按条目 id 复用 */
export function buildIndex(
  scope: MemoryScope,
  memoryFile: string,
  md: string,
  previous: MemoryIndex | null,
): MemoryIndex {
  const prevById = new Map((previous?.chunks ?? []).map((chunk) => [chunk.id, chunk]));
  let prevByText: Map<string, IndexedChunk> | undefined;
  const lookup = (id: string, section: string, text: string) => {
    const prev = prevById.get(id);
    if (prev || !previous?.chunks.length) return prev;
    // Build the legacy, whitespace-insensitive lookup only for a changed or imported entry.
    prevByText ??= new Map(previous.chunks.map((c) => [`${c.section}:${normalizeBullet(c.text)}`, c]));
    return prevByText.get(`${section}:${normalizeBullet(text)}`);
  };
  const seen = new Set<string>();
  const chunks: IndexedChunk[] = [];
  const slicePlans: Record<string, SemanticSlice[]> = {};
  for (const item of extractChunks(md)) {
    const baseId = hashText(`${scope}:${item.section}:${item.text}`);
    const plan = validateSlices(item.text, previous?.slicePlans?.[baseId]);
    if (plan) slicePlans[baseId] = plan;
    const lines = item.text.split("\n");
    const parts = plan ?? [{ start: 1, end: lines.length, kw: [], summary: "" }];
    for (const [partIndex, part] of parts.entries()) {
      const text = parts.length === 1 ? item.text : lines.slice(part.start - 1, part.end).join("\n").trim();
      const id = parts.length === 1 ? baseId : hashText(`${scope}:${item.section}:${text}`);
      if (seen.has(id)) continue;
      seen.add(id);
      const prev = plan ? undefined : lookup(id, item.section, text);
      chunks.push({
        id,
        section: item.section,
        text,
        kw: plan ? part.kw : prev?.kw ?? [],
        summary: plan ? part.summary : prev?.summary ?? "",
        order: item.order + partIndex / parts.length,
        enriched: plan ? true : prev?.enriched ?? false,
        parentId: item.parentId,
        lineStart: item.lineStart + part.start - 1,
        lineEnd: Math.min(item.lineEnd, item.lineStart + part.end - 1),
        sourcePath: memoryFile,
        baseId,
      });
    }
  }
  return {
    version: INDEX_VERSION,
    scope,
    sourcePath: memoryFile,
    sourceHash: hashText(md),
    enrichedBy: previous?.enrichedBy,
    updatedAt: Date.now(),
    chunks,
    slicePlans,
  };
}

export async function loadIndex(memoryFile: string): Promise<MemoryIndex | null> {
  try {
    const parsed = JSON.parse(await readText(indexFilePath(memoryFile))) as MemoryIndex;
    if ([INDEX_VERSION, 4, 3].includes(parsed?.version) && Array.isArray(parsed.chunks)) {
      parsed.chunks = parsed.chunks.filter((chunk) => chunk && typeof chunk.id === "string" &&
        typeof chunk.text === "string" && typeof chunk.section === "string").map((chunk) => ({ ...chunk,
          kw: Array.isArray(chunk.kw) ? chunk.kw.filter((word) => typeof word === "string") : [],
          summary: typeof chunk.summary === "string" ? chunk.summary : "", enriched: chunk.enriched === true }));
      return parsed;
    }
  } catch { /* 索引缺失/损坏都按重建处理 */ }
  return null;
}

export async function saveIndex(memoryFile: string, index: MemoryIndex): Promise<void> {
  await withFileMutationQueue(indexFilePath(memoryFile), async () => {
    await writeText(indexFilePath(memoryFile), JSON.stringify({ ...index, updatedAt: Date.now() }));
  });
  try { syncSource(index); } catch { /* SQLite is a rebuildable cache. */ }
}

export interface ScopeView {
  file: string;
  md: string;
  index: MemoryIndex;
}

export async function loadSourceView(file: string, scope: MemoryScope): Promise<ScopeView | null> {
  const md = await readText(file);
  if (!md.trim()) return null;
  const index = buildIndex(scope, file, md, await loadIndex(file));
  return { file, md, index };
}

/** Maintenance refreshes caches under the same lock as clear. Search is read-only. */
export async function withScopeView<T>(
  cwd: string, scope: "global" | "project", use: (view: ScopeView) => T,
): Promise<T | null> {
  const file = scope === "global" ? globalMemoryPath() : projectMemoryPath(cwd);
  if (!existsSync(file)) return null;
  return withWriter(file, async () => {
    const view = await loadSourceView(file, scope);
    if (view) {
      try { syncSource(view.index); } catch { /* Continue lexical search if SQLite is unavailable. */ }
    }
    return view ? use(view) : null;
  });
}

export function loadScopeView(cwd: string, scope: "global" | "project"): Promise<ScopeView | null> {
  return withScopeView(cwd, scope, (view) => view);
}
