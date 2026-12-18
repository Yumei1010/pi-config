import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { lstat } from "node:fs/promises";
import { atomicWrite, projectMemoryPath, readText } from "./files.ts";
import { sourceId } from "./store.ts";
import { appendToSection } from "./document.ts";
import { updateMemory, withWriter } from "./repository.ts";
import { recordCommand } from "./record-commands.ts";
import type { MemoryScope } from "./indexing.ts";

export const LIBRARY_COMMANDS = ["library", "library list", "library subscribe", "library unsubscribe", "library append", "library manage"];
const registry = () => join(getAgentDir(), "memory-libraries.json");
const key = (cwd: string) => sourceId(projectMemoryPath(cwd));
const validName = (name: unknown): name is string => typeof name === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(name)
  && !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name);

async function check(path: string, directory = false) {
  try {
    const stat = await lstat(path);
    if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
      throw new Error("共享库路径含链接或文件类型异常：" + path);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function location(name: string) {
  if (!validName(name)) throw new Error("库名使用 1–64 位小写字母、数字、下划线和连字符，以字母或数字开头。");
  const root = join(getAgentDir(), "memory-libraries");
  const dir = join(root, name);
  await check(root, true);
  await check(dir, true);
  for (const base of ["memory.md", "memory.entries.json", "memory.history.json", "memory.index.json"]) {
    await check(join(dir, base));
  }
  return join(dir, "memory.md");
}

/** Subscriptions are local to this agent. A checked-out project cannot subscribe itself. */
async function subscriptions(): Promise<Record<string, string[]>> {
  await check(registry());
  const raw = await readText(registry());
  if (!raw) return {};
  const data = JSON.parse(raw);
  if (data?.version !== 1 || !data.projects || typeof data.projects !== "object" || Array.isArray(data.projects) ||
      Object.entries(data.projects).some(([k, names]) => !/^[a-f0-9]{64}$/.test(k)
        || !Array.isArray(names) || !names.every(validName))) throw new Error("共享库订阅配置损坏：" + registry());
  return data.projects;
}

export async function libraries(cwd: string) {
  const files: { file: string; scope: MemoryScope }[] = [];
  const issues: string[] = [];
  try {
    for (const name of new Set((await subscriptions())[key(cwd)] ?? [])) {
      try { files.push({ file: await location(name), scope: `library:${name}` }); }
      catch (error) { issues.push(String(error)); }
    }
  } catch (error) { issues.push(String(error)); }
  return { files, issues };
}

export async function libraryCommand(ctx: ExtensionContext, arg: string) {
  const [, action = "list", rawName = "", ...rest] = arg.split(/\s+/);
  if (action === "list") {
    const { files, issues } = await libraries(ctx.cwd);
    ctx.ui.notify([`当前项目订阅了 ${files.length} 个共享库`, ...files.map(({ file, scope }) =>
      scope.slice(8) + "  " + file), ...issues, "/memory library subscribe <库名> · append <库名> <内容> · unsubscribe <库名>"].join("\n"), "info");
    return;
  }
  const name = rawName.toLowerCase();
  const project = key(ctx.cwd);
  if (!validName(name)) throw new Error("库名使用 1–64 位英文字母、数字、下划线和连字符，避开设备名。");
  if ((action === "subscribe" || action === "unsubscribe") && !rest.length) {
    if (action === "subscribe") await location(name);
    await withWriter(registry(), async () => {
      const projects = await subscriptions();
      const active = new Set(projects[project] ?? []);
      if (action === "subscribe") active.add(name);
      else active.delete(name);
      if (active.size) projects[project] = [...active].sort();
      else delete projects[project];
      await atomicWrite(registry(), JSON.stringify({ version: 1, projects }, null, 2));
    });
    ctx.ui.notify(action === "subscribe" ? `已订阅 ${name}，相关内容可随问题注入当前项目的会话。` :
      `已取消订阅 ${name}，保留共享库原文。`, "info");
    return;
  }
  if (!["append", "manage"].includes(action)) throw new Error("用法 /memory library list");
  if (!(await subscriptions())[project]?.includes(name)) throw new Error("请先订阅该共享库。");
  const file = await location(name);
  if (action === "manage") {
    const request = arg.replace(/^library\s+manage\s+\S+\s*/, "") || "entries";
    if (!await recordCommand(ctx, request, () => {}, { file, name })) throw new Error("用法 /memory library manage <库名> entries|history|edit|archive 等");
    return;
  }
  if (!rest.length) throw new Error("用法 /memory library append <库名> <内容>");
  const result = await updateMemory(file, "共享库追加", (s) => ({
    ...s, text: appendToSection(s.text, "notes", arg.replace(/^library\s+append\s+\S+\s+/, "")).text,
  }), undefined, { cache: false });
  ctx.ui.notify(result.changed ? `已追加到共享库 ${name}。` : "内容已存在。", "info");
}
