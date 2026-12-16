#!/usr/bin/env node
/**
 * 探测 Command Code 当前套餐真正可用的模型，写入 `~/.pi/agent/commandcode-available.json`。
 *
 * 背景：`/provider/v1/models` 返回的是**全部**模型，不管你的套餐含不含；
 * 套餐外模型只会在真正推理时回 403 `MODEL_NOT_IN_PLAN`。pi 的模型选择器没法过滤，
 * 所以由 `extensions/commandcode-plan` 在启动时读这份快照，只把可用模型交给 provider。
 *
 * 每个模型发一个 max_tokens=16 的最小请求（403 不计费，200 的请求成本可忽略），
 * 6 路并发，全量约 30–60 秒。
 *
 * 用法：
 *   node scripts/commandcode-plan-probe.mjs           # 探测并写快照
 *   node scripts/commandcode-plan-probe.mjs --dry      # 只打印，不写文件
 *   node scripts/commandcode-plan-probe.mjs --ids a,b  # 只探测指定模型
 */

import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_API_BASE = "https://api.commandcode.ai/provider/v1";
const CONCURRENCY = 6;
const PROBE_MAX_TOKENS = 16;
const SNAPSHOT_VERSION = 1;

const args = process.argv.slice(2);
const dryRun = args.includes("--dry");
const onlyArg = args.find((a) => a.startsWith("--ids="));
const onlyIds = onlyArg ? onlyArg.slice("--ids=".length).split(",").map((s) => s.trim()).filter(Boolean) : undefined;

const apiBase = (process.env.COMMANDCODE_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, "");
// pi 会话内的 commandcode-plan 会把 COMMANDCODE_MODELS_URL 设成过滤后的 data: URL；
// 探测必须对着真实目录，否则只能看到上一份快照里的模型。
const envModelsUrl = process.env.COMMANDCODE_MODELS_URL;
if (envModelsUrl?.startsWith("data:")) {
  console.warn("忽略 COMMANDCODE_MODELS_URL 的 data: 目录（来自 pi 会话内的 commandcode-plan），改从真实 API 探测");
}
const modelsUrl = envModelsUrl && !envModelsUrl.startsWith("data:") ? envModelsUrl : `${apiBase}/models`;
const snapshotPath = process.env.COMMANDCODE_AVAILABLE_CACHE ?? join(homedir(), ".pi", "agent", "commandcode-available.json");

async function readApiKey() {
  const env = process.env.COMMAND_CODE_API_KEY || process.env.COMMANDCODE_API_KEY;
  if (env) return env.trim();

  // pi 的凭据库优先：provider 在运行期用的就是它，`~/.commandcode/auth.json` 很容易留着旧 key
  for (const parts of [[".pi", "agent", "auth.json"], [".commandcode", "auth.json"], [".omp", "agent", "auth.json"]]) {
    try {
      const parsed = JSON.parse(await readFile(join(homedir(), ...parts), "utf-8"));
      if (typeof parsed?.apiKey === "string" && parsed.apiKey) return parsed.apiKey;
      for (const name of ["commandcode", "command-code"]) {
        const entry = parsed?.[name];
        if (typeof entry === "string" && entry) return entry;
        if (entry && typeof entry === "object") {
          const key = entry.key ?? entry.access;
          if (typeof key === "string" && key) return key;
        }
      }
    } catch {
      // 文件不存在或格式不对：继续看下一个来源
    }
  }
  return undefined;
}

function probeTarget(model) {
  const isClaude = (model.supported_endpoints ?? []).includes("/messages");
  if (isClaude) {
    return {
      url: `${apiBase.replace(/\/v1$/, "")}/v1/messages`,
      body: { model: model.id, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: "user", content: "hi" }] },
    };
  }
  return {
    url: `${apiBase}/chat/completions`,
    body: { model: model.id, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: "user", content: "hi" }] },
  };
}

function classify(status, text) {
  if (status >= 200 && status < 300) return { ok: true, code: "ok" };
  const code = text.match(/"code"\s*:\s*"([^"]+)"/)?.[1];
  if (code === "upstream_refused") return { ok: false, code: "upstream_refused" };
  if (text.includes("MODEL_NOT_IN_PLAN")) {
    const tier = text.match(/available in ([A-Za-z ]+?) plans/)?.[1];
    return { ok: false, code: tier ? `not_in_plan(${tier.trim()})` : "not_in_plan" };
  }
  if (code === "model_region_unavailable") return { ok: false, code: "region_unavailable" };
  if (status === 404) return { ok: false, code: "not_found" };
  if (status === 400) return { ok: false, code: "bad_request" };
  if (status === 401) return { ok: false, code: "unauthorized" };
  return { ok: false, code: code ?? `http_${status}` };
}

async function probeModel(model, key) {
  const { url, body } = probeTarget(model);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    return { id: model.id, status: res.status, ...classify(res.status, text) };
  } catch (error) {
    return { id: model.id, status: 0, ok: false, code: `error:${error.message}` };
  }
}

const key = await readApiKey();
if (!key) {
  console.error("找不到 Command Code API key（环境变量 COMMAND_CODE_API_KEY 或 ~/.pi/agent/auth.json）");
  process.exit(1);
}

const catalogRes = await fetch(modelsUrl, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(30_000) });
if (!catalogRes.ok) {
  console.error(`拉取模型目录失败：HTTP ${catalogRes.status}`);
  process.exit(1);
}
const catalog = await catalogRes.json();
let models = catalog.data ?? [];
if (onlyIds?.length) models = models.filter((m) => onlyIds.includes(m.id));

console.log(`探测 ${models.length} 个模型（并发 ${CONCURRENCY}）…`);
const queue = [...models];
const results = [];
await Promise.all(
  Array.from({ length: CONCURRENCY }, async () => {
    while (queue.length) {
      const model = queue.shift();
      const result = await probeModel(model, key);
      results.push(result);
      const label = result.ok ? "OK " : "—  ";
      console.log(`${label} ${result.id}${result.ok ? "" : `  ${result.code}`}`);
    }
  }),
);

const byId = new Map(results.map((r) => [r.id, r]));
const ordered = models.map((m) => byId.get(m.id));
const available = ordered.filter((r) => r.ok).map((r) => r.id);
const snapshot = {
  version: SNAPSHOT_VERSION,
  checkedAt: new Date().toISOString(),
  source: modelsUrl,
  totals: { catalog: ordered.length, available: available.length },
  models: ordered.map((r) => ({ id: r.id, ok: r.ok, status: r.status, code: r.code })),
};

console.log(`\n可用 ${available.length} / ${ordered.length}`);
if (dryRun) {
  console.log("（--dry：未写入快照）");
} else {
  await writeFile(snapshotPath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf-8");
  console.log(`已写入 ${snapshotPath}（重开 pi 或 /reload 生效）`);
}
