import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isAbsolute } from "node:path";
import { cloudPush, cloudPull, cloudDiff, cloudResolve, cloudStatus, loadCloudConfig, saveCloudConfig } from "./sync.ts";

export const CLOUD_COMMANDS = ["cloud", "cloud set", "cloud push", "cloud pull", "cloud diff", "cloud conflicts",
  "cloud resolve", "cloud status", "cloud on", "cloud off"];

export async function cloudCommand(ctx: ExtensionContext, arg: string, onChange: () => void) {
  const sub = arg.slice("cloud".length).trim();
  const [action, scope, choice, extra] = sub.split(/\s+/);
  if (action === "set") {
    const repoUrl = sub.slice(3).trim();
    if ((!/^(https?:\/\/|git@|file:)/.test(repoUrl) && !isAbsolute(repoUrl))
        || /[\r\n\0]/.test(repoUrl) || /^https?:\/\/[^/]+@/i.test(repoUrl)) {
      throw new Error("用法 /memory cloud set <私有仓库URL或本地绝对路径>。请使用 Git 凭据管理器，勿在地址中填写凭据。");
    }
    const prev = await loadCloudConfig();
    await saveCloudConfig({ repoUrl, autoSync: prev?.repoUrl === repoUrl && prev.autoSync });
    ctx.ui.notify("已配置云端记忆仓库。可先运行 /memory cloud diff 查看差异，再选择 push 或 pull。", "info");
    return;
  }
  if (!sub || sub === "status") {
    ctx.ui.notify(await cloudStatus(ctx.cwd), "info");
    return;
  }
  if (sub === "on" || sub === "off") {
    const config = await loadCloudConfig();
    if (!config) throw new Error("未配置云端仓库。先运行 /memory cloud set <URL>");
    await saveCloudConfig({ ...config, autoSync: sub === "on" });
    ctx.ui.notify(sub === "on" ? "自动推送已开启，检测到本地记忆变化后同步。" : "自动推送已关闭。", "info");
    return;
  }
  let result;
  if (sub === "push" || sub === "sync") result = await cloudPush(ctx.cwd);
  else if (sub === "pull") result = await cloudPull(ctx.cwd);
  else if (sub === "diff" || sub === "conflicts") result = await cloudDiff(ctx.cwd, sub === "conflicts");
  else if (action === "resolve" && !extra) {
    if (!ctx.hasUI || !ctx.ui.confirm) throw new Error("处理冲突需要交互确认，未作更改。");
    result = await cloudResolve(ctx.cwd, scope, choice, (message) => ctx.ui.confirm("处理同步冲突", message));
  } else throw new Error("用法 /memory cloud set <URL> · diff · conflicts · resolve <project|global> <local|remote> · push · pull · status · on · off");
  if (result.ok && (sub === "pull" || choice === "remote")) onChange();
  ctx.ui.notify(result.message, result.ok ? "info" : "error");
}
