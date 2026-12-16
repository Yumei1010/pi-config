/**
 * Command Code 套餐过滤（commandcode-plan）
 *
 * 背景：`/provider/v1/models` 返回的是 **全部** 模型（当前 115 个），与你的套餐无关；
 * 套餐外的模型只在真正推理时回 403 `MODEL_NOT_IN_PLAN`。pi 的模型选择器没有「隐藏模型」
 * 能力（`models.json` 只能覆盖、不能删除），所以这里在**provider 注册之前**换掉模型目录：
 *
 * 1. 读可用性快照 `~/.pi/agent/commandcode-available.json`（由 scripts/commandcode-plan-probe.mjs 探测生成）
 * 2. 拉一次公开的模型目录（该端点不需要鉴权）
 * 3. 只保留快照里标记为可用的模型，序列化成 `data:` URL 写进 `COMMANDCODE_MODELS_URL`
 *
 * pi-commandcode-provider 的工厂在读取这个环境变量后才拉目录，所以它注册的就只剩可用模型；
 * 定价、路由（responses/chat-completions/messages）、/commandcode-refresh 行为全部不变。
 *
 * 加载顺序很重要：本仓库 `pi.extensions` 把 `extensions` 目录排在 node_modules 之前，
 * 因此本扩展的工厂一定跑在 pi-commandcode-provider 之前。快照缺失或不合法时什么都不做
 * （退化成显示全部模型），不会影响正常的 provider 行为。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const PROVIDER_ID = "commandcode";
const DEFAULT_MODELS_URL = "https://api.commandcode.ai/provider/v1/models";
const SNAPSHOT_FILE = "commandcode-available.json";
/** 快照超过这个天数就提示重新探测（套餐变动后模型可用性会变） */
const STALE_DAYS = 14;
// /reload 会重新求值模块，但环境变量仍在；记录本扩展生成的 URL，避免误判为用户端点。
const runtime = globalThis as typeof globalThis & { __piConfigCommandcodeModelsUrl?: string };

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

interface CatalogModel {
  id?: unknown;
  name?: unknown;
  context_length?: unknown;
  supported_endpoints?: unknown;
}

/** pi-commandcode-provider 缓存格式（version 2）里的一条模型记录 */
interface CachedModel {
  id: string;
  name: string;
  api: "anthropic-messages" | "openai-completions" | "openai-responses";
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

const MODEL_CACHE_VERSION = 2;

function snapshotPath(): string {
  return process.env.COMMANDCODE_AVAILABLE_CACHE ?? join(getAgentDir(), SNAPSHOT_FILE);
}

/** provider 自己的模型缓存（未升级时就是它的冷启动数据源） */
function providerCachePath(): string {
  return process.env.COMMANDCODE_MODELS_CACHE ?? join(getAgentDir(), "commandcode-models.json");
}

function modelsUrl(): string {
  return process.env.COMMANDCODE_MODELS_URL ?? DEFAULT_MODELS_URL;
}

function dataUrl(payload: unknown): string {
  const json = JSON.stringify(payload);
  return `data:application/json;base64,${Buffer.from(json, "utf8").toString("base64")}`;
}

/** 只保留 provider 解析器必需的字段，尽量压小 data: URL（会进进程环境块） */
function trimCatalogModel(model: CatalogModel): CatalogModel | undefined {
  if (typeof model.id !== "string" || typeof model.name !== "string") return undefined;
  if (typeof model.context_length !== "number" || !(model.context_length > 0)) return undefined;
  return {
    id: model.id,
    name: model.name,
    context_length: model.context_length,
    ...(Array.isArray(model.supported_endpoints)
      ? { supported_endpoints: model.supported_endpoints.filter((e): e is string => typeof e === "string") }
      : {}),
  };
}

/** 与 provider 的 apiForModelId 保持一致：Claude 走 messages，其余看是否支持 /responses */
function apiFor(model: CatalogModel): CachedModel["api"] {
  const id = String(model.id);
  if (id.startsWith("claude-")) return "anthropic-messages";
  const endpoints = Array.isArray(model.supported_endpoints) ? model.supported_endpoints : [];
  return endpoints.includes("/responses") ? "openai-responses" : "openai-completions";
}

/**
 * 把过滤后的目录写成 provider 的缓存。
 *
 * provider 启动时先用缓存注册模型（然后才在后台 refresh），所以光改
 * `COMMANDCODE_MODELS_URL` 不够：首屏仍是旧缓存里的全部模型。写缓存后首次注册就是
 * 过滤后的列表，随后后台 refresh 从 data: URL 拿到同一批模型，不会再变回全量。
 */
async function primeProviderCache(models: CachedModel[]): Promise<boolean> {
  const path = providerCachePath();
  const payload = `${JSON.stringify({ version: MODEL_CACHE_VERSION, models }, null, 2)}\n`;
  try {
    const current = await readFile(path, "utf-8");
    if (current === payload) return false;
  } catch {
    // 缓存不存在或不可读：直接写
  }
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, payload, { encoding: "utf-8", mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
  return true;
}

async function readSnapshot(path: string): Promise<Snapshot> {
  const parsed: unknown = JSON.parse(await readFile(path, "utf-8"));
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as Snapshot).models)) {
    throw new Error("快照格式不合法");
  }
  const snapshot = parsed as Snapshot;
  if (snapshot.version !== 1 || typeof snapshot.checkedAt !== "string" ||
      !Number.isFinite(Date.parse(snapshot.checkedAt)) ||
      !snapshot.models.every((m) => m && typeof m.id === "string" && m.id.length > 0 && typeof m.ok === "boolean")) {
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
  if (runtime.__piConfigCommandcodeModelsUrl === process.env.COMMANDCODE_MODELS_URL) {
    delete process.env.COMMANDCODE_MODELS_URL;
  }
  delete runtime.__piConfigCommandcodeModelsUrl;
  const path = snapshotPath();
  const url = modelsUrl();

  // 用户自己配了非官方端点（镜像/代理）时不接管，避免猜错目录来源
  const managed = !process.env.COMMANDCODE_MODELS_URL || url === DEFAULT_MODELS_URL;

  let applied: { checkedAt: string; kept: number; total: number; primed: boolean } | undefined;
  let skipped: string | undefined;

  if (!managed) {
    skipped = "COMMANDCODE_MODELS_URL 已由外部指定，跳过套餐过滤";
  } else {
    try {
      const snapshot = await readSnapshot(path);
      const available = new Set(snapshot.models.filter((m) => m.ok).map((m) => m.id));
      if (available.size === 0) throw new Error("快照里没有可用模型");

      const response = await fetch(DEFAULT_MODELS_URL, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) throw new Error(`模型目录 HTTP ${response.status}`);

      const body = (await response.json()) as { data?: unknown };
      const catalog = Array.isArray(body.data) ? (body.data as CatalogModel[]) : [];
      const kept = catalog
        .filter((model) => typeof model.id === "string" && available.has(model.id))
        .map(trimCatalogModel)
        .filter((model): model is CatalogModel => model !== undefined);

      if (kept.length === 0) throw new Error("过滤后没有剩余模型");

      const cached: CachedModel[] = kept.map((model) => ({
        id: String(model.id),
        name: String(model.name),
        api: apiFor(model),
        // 下面两个字段 provider 会按自己的目录重算，这里只需要满足校验
        reasoning: false,
        contextWindow: Number(model.context_length),
        maxTokens: Math.min(Number(model.context_length), 65_536),
      }));
      const primed = await primeProviderCache(cached);

      process.env.COMMANDCODE_MODELS_URL = dataUrl({ object: "list", data: kept });
      runtime.__piConfigCommandcodeModelsUrl = process.env.COMMANDCODE_MODELS_URL;
      applied = { checkedAt: snapshot.checkedAt, kept: kept.length, total: catalog.length, primed };
    } catch (error) {
      skipped = error instanceof Error ? error.message : String(error);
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
        await new Promise<void>((resolve) => {
          execFile(
            process.execPath,
            [script],
            { cwd: join(script, "..", ".."), timeout: 300_000, maxBuffer: 4 * 1024 * 1024 },
            (error, stdout, stderr) => {
              const tail = (stdout || "").trim().split("\n").slice(-3).join("\n");
              if (error) {
                ctx.ui.notify(`探测失败：${stderr.trim() || error.message}`, "error");
              } else {
                ctx.ui.notify(`${tail}\n\n快照已更新，运行 /reload（或重开 pi）后生效。`, "info");
              }
              resolve();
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
          `本次启动已过滤：${applied.kept} / ${applied.total} 个模型可见（快照 ${applied.checkedAt}${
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
        if (arg === "list") {
          lines.push("", "可用模型：", ...ok.map((m) => `· ${m.id}`));
          const blocked = snapshot.models.filter((m) => !m.ok);
          lines.push("", "套餐外/不可用：", ...blocked.map((m) => `· ${m.id}  ${m.code ?? ""}`));
        }
      } else {
        lines.push("还没有快照：运行 /commandcode-plan refresh 生成（当前显示全部模型）");
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
