import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFile, open, mkdir, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { databasePath, syncSource } from "./store.ts";
const PROJECT_MEMORY_FILE = "memory.md";
const GLOBAL_MEMORY_FILE = "memory.md";
const CHANGES_FILE = "changes.json";
const MAX_CHANGES = 20;
interface ChangeRecord {
  path: string;
  tool: string;
  timestamp: number;
}

export function globalMemoryPath(): string {
  return join(getAgentDir(), GLOBAL_MEMORY_FILE);
}

export function projectMemoryPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, PROJECT_MEMORY_FILE);
}

export function changesPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, CHANGES_FILE);
}

export async function readText(file: string): Promise<string> {
  try { return await readFile(file, "utf-8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

/** Replace in the same directory. A failed write never truncates the previous file. */
export async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${randomUUID()}.tmp`);
  const handle = await open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, file);
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function removeDerivedFiles(file: string): Promise<void> {
  const db = databasePath(file);
  for (const path of [join(dirname(file), "memory.index.json"), db, db + "-wal", db + "-shm", db + "-journal"]) {
    await rm(path, { force: true });
  }
}

export async function writeText(file: string, content: string): Promise<void> {
  await atomicWrite(file, content);
  if (basename(file) === "memory.md") {
    if (!content.trim()) {
      await removeDerivedFiles(file);
      return;
    }
    try {
      const { buildIndex, loadIndex } = await import("./indexing.ts");
      syncSource(buildIndex(resolve(file) === resolve(globalMemoryPath()) ? "global" : "project", file, content, await loadIndex(file)));
    } catch { /* Markdown is authoritative; SQLite can be rebuilt. */ }
  }
}

export async function readChanges(cwd: string): Promise<ChangeRecord[]> {
  try {
    const parsed = JSON.parse(await readText(changesPath(cwd)));
    return Array.isArray(parsed) ? parsed.filter((item) => item && typeof item.path === "string" &&
      !/[\r\n\x00]/.test(item.path) && ["write", "edit"].includes(item.tool) && Number.isFinite(item.timestamp)) : [];
  } catch {
    return [];
  }
}

export async function writeChanges(cwd: string, changes: ChangeRecord[]): Promise<void> {
  await writeText(changesPath(cwd), JSON.stringify(changes.slice(0, MAX_CHANGES), null, 2));
}
