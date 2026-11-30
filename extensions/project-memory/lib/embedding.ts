import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { readText } from "./files.ts";
import { hashText } from "./document.ts";

export interface RagConfig {
  enabled: true;
  endpoint: string;
  model: string;
  dimensions: number;
  apiKeyEnv?: string;
  revision: string;
  minSimilarity: number;
  queryTimeoutMs: number;
}

export const ragConfigPath = (): string => join(getAgentDir(), "memory-rag.json");

/** Global configuration only: a repository cannot redirect memory to an embedding service. */
export async function loadRagConfig(): Promise<RagConfig | undefined> {
  const text = await readText(ragConfigPath());
  if (!text.trim()) return undefined;
  const value = JSON.parse(text);
  if (value?.mode === "agent") return undefined;
  if (value?.mode !== undefined && value.mode !== "vector") throw new Error("memory-rag.json 的 mode 应为 agent 或 vector");
  if (!value || value.enabled !== true) return undefined;
  if (typeof value.endpoint !== "string" || !/^https?:\/\//.test(value.endpoint) ||
      typeof value.model !== "string" || !value.model.trim() ||
      !Number.isInteger(value.dimensions) || value.dimensions < 1 || value.dimensions > 16384 ||
      (value.apiKeyEnv !== undefined && typeof value.apiKeyEnv !== "string")) {
    throw new Error("memory-rag.json 需要 endpoint、model、dimensions 和可选的 apiKeyEnv");
  }
  const endpoint = new URL(value.endpoint);
  if (endpoint.username || endpoint.password) throw new Error("embedding 凭据请通过 apiKeyEnv 提供");
  const minSimilarity = value.minSimilarity ?? 0.5;
  const queryTimeoutMs = value.queryTimeoutMs ?? 1500;
  if (typeof minSimilarity !== "number" || minSimilarity < -1 || minSimilarity > 1 ||
      !Number.isFinite(minSimilarity) || !Number.isInteger(queryTimeoutMs) || queryTimeoutMs < 100 || queryTimeoutMs > 5000) {
    throw new Error("minSimilarity 应在 -1 到 1 之间，queryTimeoutMs 应在 100 到 5000 之间");
  }
  return { enabled: true, endpoint: endpoint.href, model: value.model.trim(), dimensions: value.dimensions,
    apiKeyEnv: value.apiKeyEnv, revision: String(value.revision ?? "1"), minSimilarity, queryTimeoutMs };
}

export const modelKey = (config: RagConfig): string => hashText(JSON.stringify([
  config.endpoint, config.model, config.dimensions, config.revision, "memory-context-v1",
]));

export function normalizeVector(value: unknown, dimensions: number): number[] {
  if (!Array.isArray(value) || value.length !== dimensions || !value.every((item) => typeof item === "number" && Number.isFinite(item))) {
    throw new Error("embedding 返回的向量维度或数值不合法");
  }
  const norm = Math.hypot(...value);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("embedding 返回了无效的零向量");
  return value.map((item) => item / norm);
}

/** OpenAI-compatible embeddings wire format; independent from the active chat model. */
export async function embedTexts(config: RagConfig, input: string[], signal?: AbortSignal): Promise<number[][]> {
  const key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
  if (config.apiKeyEnv && !key) throw new Error(`未设置 embedding 环境变量 ${config.apiKeyEnv}`);
  const response = await fetch(config.endpoint, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: config.model, input, dimensions: config.dimensions, encoding_format: "float" }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error(`embedding HTTP ${response.status}`); }
  const body = await response.json() as { data?: Array<{ index: number; embedding: unknown }> };
  if (!Array.isArray(body.data) || body.data.length !== input.length) throw new Error("embedding 返回条数不匹配");
  const result: number[][] = new Array(input.length);
  for (const item of body.data) {
    if (!Number.isInteger(item.index) || item.index < 0 || item.index >= input.length || result[item.index]) {
      throw new Error("embedding 返回了重复或无效的 index");
    }
    result[item.index] = normalizeVector(item.embedding, config.dimensions);
  }
  return result;
}

const queries = new Map<string, { at: number; vector: number[] }>();
const failures = new Map<string, number>();
export async function embedQuery(config: RagConfig, query: string): Promise<number[]> {
  const provider = modelKey(config);
  const key = hashText(`${provider}:${query}`);
  const cached = queries.get(key);
  if (cached && Date.now() - cached.at < 300_000) return cached.vector;
  if (Date.now() - (failures.get(provider) ?? 0) < 30_000) throw new Error("embedding 暂不可用，使用 BM25");
  try {
    const [vector] = await embedTexts(config, [query.slice(0, 6000)], AbortSignal.timeout(config.queryTimeoutMs));
    if (queries.size >= 128) queries.delete(queries.keys().next().value!);
    queries.set(key, { at: Date.now(), vector });
    return vector;
  } catch (error) {
    if (failures.size >= 32) failures.delete(failures.keys().next().value!);
    failures.set(provider, Date.now());
    throw error;
  }
}
