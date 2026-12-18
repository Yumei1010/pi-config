/** 在捆绑 provider 初始化前用套餐快照过滤模型。冷启动和后台刷新共用同一份目录。 */
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_MODELS_URL, filterCatalog } from "./catalog.ts";

const STALE_DAYS = 14;
const runtime = globalThis as typeof globalThis & { __piConfigRestoreCatalog?: () => void };

// provider 工厂会捕获 URL。会话开始后即可恢复，避免子进程或其他 Pi 实例继承过滤结果。
function installCatalog(pi: ExtensionAPI, data: unknown[]) {
  const original = process.env.COMMANDCODE_MODELS_URL;
  const encoded = Buffer.from(JSON.stringify({ object: "list", data }), "utf8").toString("base64");
  const url = `data:application/json;base64,${encoded}`;
  process.env.COMMANDCODE_MODELS_URL = url;
  const restore = () => {
    if (runtime.__piConfigRestoreCatalog !== restore) return;
    delete runtime.__piConfigRestoreCatalog;
    if (process.env.COMMANDCODE_MODELS_URL !== url) return;
    if (original === undefined) delete process.env.COMMANDCODE_MODELS_URL;
    else process.env.COMMANDCODE_MODELS_URL = original;
  };
  runtime.__piConfigRestoreCatalog = restore;
  pi.on("session_start", restore);
  pi.on("session_shutdown", restore);
}

interface SnapshotModel {
  id: string;
  ok: boolean;
  status?: number;
  code?: string;
}

interface Snapshot {
  version: number;
  checkedAt: string;
  totals?: { catalog?: number; available?: number };
  models: SnapshotModel[];
}

async function readSnapshot(path: string): Promise<Snapshot> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf-8"));
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Snapshot).models)) {
    throw new Error("快照格式不合法");
  }
  const snapshot = parsed as Snapshot;
  if (snapshot.version !== 1 || typeof snapshot.checkedAt !== "string" ||
      !Number.isFinite(Date.parse(snapshot.checkedAt)) ||
      !snapshot.models.every((m) => m && typeof m.id === "string" && m.id.trim() && typeof m.ok === "boolean") ||
      new Set(snapshot.models.map((m) => m.id)).size !== snapshot.models.length) {
    throw new Error("快照格式不合法");
  }
  return parsed as Snapshot;
}

function ageDays(iso: string): number | undefined {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return undefined;
  return (Date.now() - at) / 86_400_000;
}

function probeScriptPath(): string | undefined {
  try {
    return fileURLToPath(new URL("../../scripts/commandcode-plan-probe.mjs", import.meta.url));
  } catch {
    return undefined;
  }
}

export default async function (pi: ExtensionAPI) {
  // /reload 或未启动会话的资源扫描也可能重新求值扩展。
  runtime.__piConfigRestoreCatalog?.();
  const path = resolve(process.env.COMMANDCODE_AVAILABLE_CACHE ?? join(getAgentDir(), "commandcode-available.json"));
  const url = process.env.COMMANDCODE_MODELS_URL;
  const offline = /^(1|true|yes)$/i.test(process.env.PI_OFFLINE ?? "");
  let applied: { checkedAt: string; ids: Set<string>; total: number; primed: boolean; source: string } | undefined;
  let skipped: string | undefined;

  if (url && url !== DEFAULT_MODELS_URL) {
    skipped = "COMMANDCODE_MODELS_URL 已由外部指定，跳过套餐过滤";
  } else {
    try {
      const snapshot = await readSnapshot(path);
      const available = new Set(snapshot.models.filter((m) => m.ok).map((m) => m.id));
      if (!available.size) throw new Error("快照里没有可用模型");
      const { data, total, primed, source } = await filterCatalog(available, offline);
      installCatalog(pi, data);
      applied = { checkedAt: snapshot.checkedAt, ids: new Set(data.map((m) => m.id)), total, primed, source };
    } catch (error) {
      skipped = error instanceof Error ? error.message : String(error);
      // 离线且没有可用快照时，空目录会让 provider 保留本地缓存，不再发起网络刷新。
      if (offline) installCatalog(pi, []);
    }
  }

  pi.registerCommand("commandcode-plan", {
    description: "Command Code 套餐过滤：查看可用模型快照 / refresh 重新探测（隐藏套餐外模型）",
    getArgumentCompletions: (prefix) =>
      ["refresh", "list"].filter((w) => w.startsWith(prefix)).map((w) => ({ value: w, label: w })),
    handler: async (args, ctx) => {
      const arg = args.trim();

      if (arg === "refresh") {
        const script = probeScriptPath();
        if (!script) {
          ctx.ui.notify("找不到探测脚本 scripts/commandcode-plan-probe.mjs", "error");
          return;
        }
        ctx.ui.notify("正在探测套餐可用模型（每个模型一个最小请求，约 30–60 秒）…", "info");
        await new Promise<void>((finish) => {
          execFile(
            process.execPath,
            [script],
            {
              env: { ...process.env, PI_CODING_AGENT_DIR: resolve(getAgentDir()), COMMANDCODE_AVAILABLE_CACHE: path },
              timeout: 300_000, maxBuffer: 4 * 1024 * 1024,
            },
            (error, stdout, stderr) => {
              const tail = (stdout || "").trim().split("\n").slice(-3).join("\n");
              if (error) {
                ctx.ui.notify(`探测失败：${stderr.trim() || error.message}`, "error");
              } else {
                ctx.ui.notify(`${tail}\n\n快照已更新，运行 /reload（或重开 pi）后生效。`, "info");
              }
              finish();
            },
          );
        });
        return;
      }

      let snapshot: Snapshot | undefined;
      try {
        snapshot = await readSnapshot(path);
      } catch {
        snapshot = undefined;
      }

      const lines: string[] = [`快照：${path}`];
      if (applied) {
        lines.push(
          `本次启动已过滤：${applied.ids.size} / ${applied.total} 个模型可见（${applied.source}，快照 ${applied.checkedAt}${
            applied.primed ? "，已重置 provider 缓存" : ""
          }）`,
        );
      } else {
        lines.push(`本次启动未过滤：${skipped ?? "无快照"}`);
      }
      if (snapshot) {
        const ok = snapshot.models.filter((m) => m.ok);
        const days = ageDays(snapshot.checkedAt);
        lines.push(
          `快照内容：可用 ${ok.length} / ${snapshot.models.length}（${snapshot.checkedAt}${
            days !== undefined ? `，${days.toFixed(1)} 天前` : ""
          }）`,
        );
        if (days !== undefined && days > STALE_DAYS) {
          lines.push(`快照已超过 ${STALE_DAYS} 天，套餐或目录可能已变；建议 /commandcode-plan refresh`);
        }
        const loaded = applied?.ids;
        const missing = loaded ? ok.filter((m) => !loaded.has(m.id)) : [];
        if (applied && applied.checkedAt !== snapshot.checkedAt) {
          lines.push("磁盘快照已更新，运行 /reload 重新加载。");
        }
        if (missing.length) lines.push(`快照中有 ${missing.length} 个可用模型未进入本次目录。`);
        if (arg === "list") {
          lines.push("", loaded ? "本次过滤后模型：" : "快照可用模型：",
            ...Array.from(loaded ?? ok.map((m) => m.id), (id) => `· ${id}`));
          if (missing.length) lines.push("", "快照可用但本次目录缺失：", ...missing.map((m) => `· ${m.id}`));
          const blocked = snapshot.models.filter((m) => !m.ok);
          lines.push("", "快照中套餐外或不可用：", ...blocked.map((m) => `· ${m.id}  ${m.code ?? ""}`));
        }
      } else {
        lines.push("无法读取有效快照，运行 /commandcode-plan refresh 重新生成。");
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
