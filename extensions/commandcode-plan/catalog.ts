import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const DEFAULT_MODELS_URL = "https://api.commandcode.ai/provider/v1/models";
const MODEL_CACHE_VERSION = 2;

interface CatalogModel {
  id: string;
  name: string;
  context_length: number;
  supported_endpoints?: string[];
}

interface CachedModel {
  id: string;
  name: string;
  api: "anthropic-messages" | "openai-completions" | "openai-responses";
  reasoning: boolean;
  contextWindow: number;
  maxTokens: number;
}

function isModel(value: unknown): value is CatalogModel {
  if (!value || typeof value !== "object") return false;
  const m = value as Partial<CatalogModel>;
  return typeof m.id === "string" && !!m.id.trim() && typeof m.name === "string" && !!m.name.trim()
    && typeof m.context_length === "number" && Number.isFinite(m.context_length) && m.context_length > 0
    && (m.supported_endpoints === undefined ||
      (Array.isArray(m.supported_endpoints) && m.supported_endpoints.every((e) => typeof e === "string")));
}

/** 与捆绑 provider 的 apiForModelId 一致，仅 /responses 需要额外的路由元数据。 */
function apiFor(model: CatalogModel): CachedModel["api"] {
  if (model.id.startsWith("claude-")) return "anthropic-messages";
  return model.supported_endpoints?.includes("/responses") ? "openai-responses" : "openai-completions";
}

function toCache(model: CatalogModel): CachedModel {
  return {
    id: model.id, name: `${model.name} (CC)`, api: apiFor(model),
    // provider 读取时按 id 重新计算 reasoning 和 maxTokens。
    reasoning: false, contextWindow: model.context_length, maxTokens: Math.min(model.context_length, 65_536),
  };
}

async function readCache(path: string): Promise<CachedModel[]> {
  try {
    const cache = JSON.parse(await readFile(path, "utf8"));
    if (cache?.version !== MODEL_CACHE_VERSION || !Array.isArray(cache.models)) return [];
    const models: CachedModel[] = cache.models;
    if (!models.every((m) => m && typeof m.reasoning === "boolean"
      && Number.isFinite(m.maxTokens) && m.maxTokens > 0
      && isModel({ id: m.id, name: m.name, context_length: m.contextWindow }))) return [];
    return new Set(models.map((m) => m.id)).size === models.length ? models : [];
  } catch {
    return [];
  }
}

function fromCache(model: CachedModel): CatalogModel {
  return {
    id: model.id, name: model.name.replace(/ \(CC\)$/, ""), context_length: model.contextWindow,
    ...(model.api === "openai-responses" ? { supported_endpoints: ["/responses"] } : {}),
  };
}

async function fetchCatalog(): Promise<CatalogModel[]> {
  const response = await fetch(DEFAULT_MODELS_URL, {
    headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`模型目录 HTTP ${response.status}`);
  }
  const body = await response.json() as { data?: unknown };
  if (!Array.isArray(body?.data) || !body.data.length) throw new Error("模型目录为空");
  // 和 provider 一样，非数组的可选路由字段视为缺省，忽略数组中的非字符串项。
  const models = body.data.map((m) => ({
    id: m?.id, name: m?.name, context_length: m?.context_length,
    supported_endpoints: Array.isArray(m?.supported_endpoints)
      ? m.supported_endpoints.filter((e: unknown) => typeof e === "string") : undefined,
  }));
  if (!models.every(isModel) || new Set(models.map((m) => m.id)).size !== models.length) {
    throw new Error("模型目录为空、格式错误或含重复 ID");
  }
  return models;
}

async function writeCache(path: string, models: CachedModel[]) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify({ version: MODEL_CACHE_VERSION, models }, null, 2) + "\n", { mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** 冷启动读磁盘，后台刷新读 URL。两者必须来源于同一份过滤结果。 */
export async function filterCatalog(available: Set<string>, offline: boolean) {
  const path = process.env.COMMANDCODE_MODELS_CACHE ?? join(getAgentDir(), "commandcode-models.json");
  const cached = await readCache(path);
  let source = "在线目录";
  let catalog: CatalogModel[];
  if (offline) {
    source = "离线缓存";
    catalog = cached.map(fromCache);
  } else {
    try {
      catalog = await fetchCatalog();
    } catch (error) {
      if (!cached.length) throw error;
      source = "目录获取失败，使用缓存";
      catalog = cached.map(fromCache);
    }
  }
  const kept = catalog.filter((m) => available.has(m.id));
  if (!kept.length) throw new Error(`${source}中没有与快照匹配的模型`);

  // 名称、路由和上下文已一致时，保留 provider 已算出的推理能力与输出上限。
  const models = kept.map(toCache);
  const primed = models.length !== cached.length || models.some((model, i) => {
    const old = cached[i];
    return model.id !== old.id || model.name !== old.name || model.api !== old.api || model.contextWindow !== old.contextWindow;
  });
  if (primed) await writeCache(path, models);
  return { data: models.map(fromCache), total: catalog.length, source, primed };
}
