import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { changeEntry, listEntries, stateName, type EntryAction } from "./entries.ts";
import { formatSize, SECTION_TITLES } from "./document.ts";
import { findVersion, history, purgeMemory, readSnapshot, revisionOf, snapshotDiff, updateMemory } from "./repository.ts";
import { globalMemoryPath, projectMemoryPath } from "./files.ts";

const actions: readonly EntryAction[] = ["pin", "unpin", "archive", "activate", "done", "verify", "supersede", "edit"];
export const RECORD_COMMANDS = ["history", "diff", "restore", "entries", ...actions];

export async function clearScope(ctx: ExtensionContext, global: boolean): Promise<boolean> {
  if (!ctx.hasUI || !ctx.ui.confirm) throw new Error("需要交互确认才能清空记忆，未作更改。");
  const file = global ? globalMemoryPath() : projectMemoryPath(ctx.cwd);
  return purgeMemory(file, () => ctx.ui.confirm(global ? "清空全局记忆" : "清空项目记忆",
    `清空 ${file} 及本地版本历史、条目元数据、关键词、向量缓存${global ? "" : "和近期文件记录"}？此操作不可撤销。云端和会话记录会保留。`),
    global ? undefined : ctx.cwd);
}

export async function recordCommand(
  ctx: ExtensionContext, arg: string, changed: (purge: boolean, global: boolean) => void,
  library?: { name: string; file: string },
): Promise<boolean> {
  const global = !library && (arg === "clear-global" || arg.startsWith("global "));
  const request = global ? arg.replace(/^global\s+/, "") : arg;
  const [action, id, ...rest] = request.split(/\s+/);
  if (action === "clear" || action === "clear-global") {
    if (library) throw new Error("共享库可能被其他项目使用，请归档条目或取消订阅。");
    if (id) throw new Error("请使用 /memory clear 或 /memory clear-global");
    if (await clearScope(ctx, global)) {
      changed(true, global);
      ctx.ui.notify(`已清空${global ? "全局" : "项目"}记忆和本地历史、缓存。`, "info");
    }
    return true;
  }
  if (!RECORD_COMMANDS.includes(action)) return false;
  const file = library?.file ?? (global ? globalMemoryPath() : projectMemoryPath(ctx.cwd));
  const scope = library ? "共享库 " + library.name : global ? "全局" : "项目";
  const cmd = library ? "/memory library manage " + library.name : global ? "/memory global" : "/memory";
  const options = { cache: !library };
  if (action === "history") {
    const versions = await history(file);
    const lines = versions.map((v) => `${v.revision.slice(0, 12)}  ${v.savedAt}  ${v.reason}  ${formatSize(v.text.length)}`);
    ctx.ui.notify([`${scope}记忆的本地历史（${lines.length}）`, ...lines, `${cmd} diff <版本> · ${cmd} restore <版本>`].join("\n"), "info");
    return true;
  }
  const current = await readSnapshot(file);
  if (action === "diff" || action === "restore") {
    if (action === "restore" && !id) throw new Error(`用法 ${cmd} restore <版本>`);
    const version = findVersion(await history(file), id);
    if (action === "diff") {
      ctx.ui.notify(`${version.revision.slice(0, 12)} → 当前\n${snapshotDiff(version, current)}`, "info");
      return true;
    }
    if (!ctx.hasUI || !ctx.ui.confirm) throw new Error("恢复历史版本需要交互确认，未作更改。");
    if (!await ctx.ui.confirm(`恢复${scope}记忆 ${id}？`, snapshotDiff(current, version))) return true;
    await updateMemory(file, "恢复版本", () => version, revisionOf(current), options);
    changed(false, global);
    ctx.ui.notify(`已恢复${scope}记忆 ${id}，改写前的版本已保留。`, "info");
    return true;
  }
  if (action === "entries") {
    const page = Number(id ?? 1);
    const entries = listEntries(current);
    const pages = Math.max(1, Math.ceil(entries.length / 12));
    if (!Number.isInteger(page) || page < 1 || page > pages) throw new Error(`页码范围 1–${pages}`);
    const rows = entries.slice((page - 1) * 12, page * 12).map((entry) => {
      const m = entry.meta;
      return `${entry.id.slice(0, 12)}  [${SECTION_TITLES[entry.section] ?? entry.section} · ${stateName[m?.state ?? "active"]}${m?.pinned ? " · 固定" : ""}] ${entry.text.replace(/\s+/g, " ").slice(0, 90)}` +
        (m?.supersedes ? " ← " + m.supersedes.slice(0, 12) : "") + (m?.verifiedAt ? " 核实于 " + m.verifiedAt.slice(0, 10) : "") +
        (m ? `  ${m.source === "model" ? "模型" : "手动"} · ${m.updatedAt.slice(0, 10)}` : "");
    });
    ctx.ui.notify([`${scope}记忆 ${entries.length} 条（第 ${page}/${pages} 页）`, ...rows,
      `${cmd} entries <页码> · pin / done / verify / archive / activate <ID>`].join("\n"), "info");
    return true;
  }
  if (!id) throw new Error(`请先用 ${cmd} entries 查看条目 ID`);
  const extra = request.replace(/^\S+\s+\S+\s*/, "");
  if (rest.length && action !== "edit" && action !== "supersede") throw new Error(`用法 ${cmd} ${action} <ID>`);
  const next = changeEntry(current, action as EntryAction, id, extra);
  await updateMemory(file, `条目 ${action}`, () => next, revisionOf(current), options);
  changed(false, global);
  ctx.ui.notify(`已更新${scope}记忆条目 ${id}（${action}）。`, "info");
  return true;
}
