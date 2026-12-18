import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isAbsolute, join } from "node:path";
import { readText } from "./files.ts";
import { hashText } from "./document.ts";
import { cancelable } from "./index-jobs.ts";
import { closeLocalEncoder, defaultModelDir, encodeLocal, manifest, type LocalOptions } from "./local-encoder.ts";

interface BaseConfig {
  enabled: true;
  model: string;
  dimensions: number;
  revision: string;
  minSimilarity: number;
  queryTimeoutMs: number;
}
export type RagConfig = BaseConfig & (
  | { mode: "vector"; endpoint: string; apiKeyEnv?: string }
  | ({ mode: "local" } & LocalOptions)
);

export const ragConfigPath = (): string => join(getAgentDir(), "memory-rag.json");

/** Global configuration only: a repository cannot redirect memory or choose an executable. */
export async function loadRagConfig(): Promise<RagConfig | undefined> {
  const text = await readText(ragConfigPath());
  if (!text.trim()) return undefined;
  let value;
  try { value = JSON.parse(text); }
  catch { throw new Error("memory-rag.json 不是有效 JSON"); }
  if (value?.mode === "agent") return undefined;
  if (value?.mode !== undefined && !["vector", "local"].includes(value.mode)) {
    throw new Error("memory-rag.json 的 mode 应为 agent、local 或 vector");
  }
  const local = value?.mode === "local";
  if (local && value.enabled !== true) throw new Error("本地检索需要 enabled=true，未开启时仅做 BM25 检索");
  if (!value || value.enabled !== true) return undefined;
  const minSimilarity = value.minSimilarity ?? (local ? 0.35 : 0.5);
  const queryTimeoutMs = value.queryTimeoutMs ?? (local ? 3500 : 1500);
  if (typeof minSimilarity !== "number" || minSimilarity < -1 || minSimilarity > 1 ||
      !Number.isFinite(minSimilarity) || !Number.isInteger(queryTimeoutMs) || queryTimeoutMs < 100 || queryTimeoutMs > 5000) {
    throw new Error("minSimilarity 应在 -1 到 1 之间，queryTimeoutMs 应在 100 到 5000 之间");
  }
  if (local) {
    for (const key of ["pythonPath", "modelDir"]) {
      if (value[key] !== undefined && (typeof value[key] !== "string" || !isAbsolute(value[key]) || value[key].includes("\0"))) {
        throw new Error(key + " 需要绝对路径");
      }
    }
    return { enabled: true, mode: "local", model: manifest.model, dimensions: manifest.dimensions,
      revision: manifest.revision, modelDir: value.modelDir ?? defaultModelDir(), pythonPath: value.pythonPath,
      minSimilarity, queryTimeoutMs };
  }
  if (typeof value.endpoint !== "string" || !/^https?:\/\//.test(value.endpoint) ||
      typeof value.model !== "string" || !value.model.trim() ||
      !Number.isInteger(value.dimensions) || value.dimensions < 1 || value.dimensions > 16384 ||
      (value.apiKeyEnv !== undefined && typeof value.apiKeyEnv !== "string")) {
    throw new Error("memory-rag.json 需要 endpoint、model、dimensions 和可选的 apiKeyEnv");
  }
  const endpoint = new URL(value.endpoint);
  if (endpoint.username || endpoint.password) throw new Error("embedding 凭据请通过 apiKeyEnv 提供");
  return { enabled: true, mode: "vector", endpoint: endpoint.href, model: value.model.trim(), dimensions: value.dimensions,
    apiKeyEnv: value.apiKeyEnv, revision: String(value.revision ?? "1"), minSimilarity, queryTimeoutMs };
}

export const modelKey = (config: RagConfig): string => hashText(JSON.stringify(config.mode === "local"
  ? ["local", config.model, config.dimensions, config.revision, manifest.maxTokens, "raw-mean-v1"]
  : [config.endpoint, config.model, config.dimensions, config.revision, "memory-context-v1"]));

export function normalizeVector(value: unknown, dimensions: number): number[] {
  if (!Array.isArray(value) || value.length !== dimensions || !value.every((item) => typeof item === "number" && Number.isFinite(item))) {
    throw new Error("embedding 返回的向量维度或数值不合法");
  }
  const norm = Math.hypot(...value);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("embedding 返回了无效的零向量");
  return value.map((item) => item / norm);
}

/** Both backends share finite-value, dimension and L2 normalization checks. */
export async function embedTexts(config: RagConfig, input: string[], signal?: AbortSignal): Promise<number[][]> {
  const timeout = signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000);
  if (config.mode === "local") {
    const vectors = await encodeLocal(config, input, timeout);
    return vectors.map((vector) => normalizeVector(vector, config.dimensions));
  }
  const key = config.apiKeyEnv ? process.env[config.apiKeyEnv] : undefined;
  if (config.apiKeyEnv && !key) throw new Error(`未设置 embedding 环境变量 ${config.apiKeyEnv}`);
  const response = await fetch(config.endpoint, {
    method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
    body: JSON.stringify({ model: config.model, input, dimensions: config.dimensions, encoding_format: "float" }),
    signal: timeout,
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
const pending = new Map<string, Promise<number[]>>();
let lifetime = new AbortController();
export function closeEmbeddings(): void {
  lifetime.abort();
  lifetime = new AbortController();
  closeLocalEncoder();
  pending.clear();
  queries.clear();
  failures.clear();
}

export async function embedQuery(config: RagConfig, query: string): Promise<number[]> {
  if (config.mode === "local") query = query.trim().replace(/[?？]+$/, "").trim() || query;
  const provider = config.mode === "local"
    ? hashText(JSON.stringify([modelKey(config), config.pythonPath, config.modelDir])) : modelKey(config);
  const input = query.slice(0, 6000);
  const key = hashText(`${provider}:${input}`);
  const cached = queries.get(key);
  if (cached && Date.now() - cached.at < 300_000) return cached.vector;
  const existing = pending.get(key);
  if (existing) return existing;
  if (Date.now() - (failures.get(provider) ?? 0) < 30_000) throw new Error("embedding 暂不可用，使用 BM25");
  const session = lifetime.signal;
  const signal = AbortSignal.any([session, AbortSignal.timeout(config.queryTimeoutMs)]);
  const work = cancelable(embedTexts(config, [input], signal), signal).then(([vector]) => vector);
  pending.set(key, work);
  try {
    const vector = await work;
    session.throwIfAborted();
    if (queries.size >= 128) queries.delete(queries.keys().next().value!);
    queries.set(key, { at: Date.now(), vector });
    failures.delete(provider);
    return vector;
  } catch (error) {
    if (session.aborted) throw error;
    if (failures.size >= 32) failures.delete(failures.keys().next().value!);
    failures.set(provider, Date.now());
    throw error;
  } finally { if (pending.get(key) === work) pending.delete(key); }
}
