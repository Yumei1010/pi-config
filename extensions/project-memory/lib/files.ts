import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { syncSource } from "./store.ts";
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

function changesPath(cwd: string): string {
  return join(cwd, CONFIG_DIR_NAME, CHANGES_FILE);
}

export async function readText(file: string): Promise<string> {
  try { return await readFile(file, "utf-8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return ""; throw error; }
}

export async function writeText(file: string, content: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, content, "utf-8");
  if (basename(file) === "memory.md") {
    try {
      const { buildIndex, loadIndex } = await import("./indexing.ts");
      syncSource(buildIndex(resolve(file) === resolve(globalMemoryPath()) ? "global" : "project", file, content, await loadIndex(file)));
    } catch { /* Markdown is authoritative; SQLite can be rebuilt. */ }
  }
}

export async function readChanges(cwd: string): Promise<ChangeRecord[]> {
  try {
    const parsed = JSON.parse(await readText(changesPath(cwd)));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function writeChanges(cwd: string, changes: ChangeRecord[]): Promise<void> {
  await writeText(changesPath(cwd), JSON.stringify(changes.slice(0, MAX_CHANGES), null, 2));
}
