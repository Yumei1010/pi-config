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
 *   node scripts/commandcode-plan-probe.mjs --ids a,b  # 只探测指定模型，不替换全量快照
 */

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

const DEFAULT_API_BASE = "https://api.commandcode.ai/provider/v1";
const CONCURRENCY = 6;
const PROBE_MAX_TOKENS = 16;
const SNAPSHOT_VERSION = 1;

const { values } = parseArgs({ options: { dry: { type: "boolean" }, ids: { type: "string" } } });
const onlyIds = values.ids?.split(",").map((id) => id.trim());
if (onlyIds?.includes("")) throw new Error("--ids 需要非空的模型 ID，多个 ID 用逗号分隔");

const apiBase = (process.env.COMMANDCODE_API_BASE ?? DEFAULT_API_BASE).replace(/\/+$/, "");
// pi 会话内的 commandcode-plan 会把 COMMANDCODE_MODELS_URL 设成过滤后的 data: URL；
// 探测必须对着真实目录，否则只能看到上一份快照里的模型。
const envModelsUrl = process.env.COMMANDCODE_MODELS_URL;
if (envModelsUrl?.startsWith("data:")) {
  console.warn("忽略 COMMANDCODE_MODELS_URL 的 data: 目录（来自 pi 会话内的 commandcode-plan），改从真实 API 探测");
}
const modelsUrl = envModelsUrl && !envModelsUrl.startsWith("data:") ? envModelsUrl : `${apiBase}/models`;
const agentDir = process.env.PI_CODING_AGENT_DIR?.replace(/^~(?=[/\\]|$)/, () => homedir()) || join(homedir(), ".pi", "agent");
const snapshotPath = process.env.COMMANDCODE_AVAILABLE_CACHE ?? join(agentDir, "commandcode-available.json");

function usableKey(value) {
  const key = typeof value === "string" ? value.trim() : "";
  if (!key || key.startsWith("!") || key.startsWith("$") || /^COMMAND_?CODE_API_KEY$/.test(key)) return;
  return key;
}

async function readApiKey() {
  const env = usableKey(process.env.COMMAND_CODE_API_KEY) ?? usableKey(process.env.COMMANDCODE_API_KEY);
  if (env) return env;

  // pi 的凭据库优先：provider 在运行期用的就是它，`~/.commandcode/auth.json` 很容易留着旧 key
  for (const dir of [agentDir, join(homedir(), ".commandcode"), join(homedir(), ".omp", "agent")]) {
    try {
      const parsed = JSON.parse(await readFile(join(dir, "auth.json"), "utf-8"));
      const direct = usableKey(parsed?.apiKey);
      if (direct) return direct;
      for (const name of ["commandcode", "command-code"]) {
        const entry = parsed?.[name];
        const key = usableKey(entry) ?? usableKey(entry?.access) ?? usableKey(entry?.key);
        if (key) return key;
      }
    } catch {
      // 文件不存在或格式不对：继续看下一个来源
    }
  }
  return undefined;
}

function probeTarget(model) {
  const isClaude = model.id.startsWith("claude-") || (Array.isArray(model.supported_endpoints) && model.supported_endpoints.includes("/messages"));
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
    return { id: model.id, status: 0, ok: false, code: error.name === "TimeoutError" ? "timeout" : "network_error" };
  }
}

const key = await readApiKey();
if (!key) {
  console.error("找不到 Command Code API key（检查 COMMAND_CODE_API_KEY 或当前 Pi 配置目录的 auth.json）");
  process.exit(1);
}

// 目录可由独立镜像提供。只给实际推理端点发送凭据。
const catalogRes = await fetch(modelsUrl, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30_000) });
if (!catalogRes.ok) {
  console.error(`拉取模型目录失败：HTTP ${catalogRes.status}`);
  process.exit(1);
}
const catalog = await catalogRes.json();
const data = catalog?.data;
if (!Array.isArray(data) || !data.length || !data.every((m) => typeof m?.id === "string" && m.id.trim())
    || new Set(data.map((m) => m.id)).size !== data.length) {
  console.error("模型目录为空、缺少 ID 或含重复 ID，未修改快照");
  process.exit(1);
}
const models = onlyIds ? data.filter((m) => onlyIds.includes(m.id)) : data;
if (onlyIds && models.length !== new Set(onlyIds).size) {
  console.error("--ids 中有目录未收录的模型，未发起探测");
  process.exit(1);
}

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
const source = new URL(modelsUrl);
const snapshot = {
  version: SNAPSHOT_VERSION,
  checkedAt: new Date().toISOString(),
  source: source.origin + source.pathname,
  totals: { catalog: ordered.length, available: available.length },
  models: ordered.map((r) => ({ id: r.id, ok: r.ok, status: r.status, code: r.code })),
};

console.log(`\n可用 ${available.length} / ${ordered.length}`);
if (values.dry || onlyIds) {
  console.log("（仅诊断，未写入快照）");
} else if (!available.length) {
  console.error("全部探测失败，未修改快照。请检查凭据、套餐和网络。");
  process.exitCode = 1;
} else {
  await mkdir(dirname(snapshotPath), { recursive: true });
  const temporary = `${snapshotPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, snapshotPath);
  } finally {
    await rm(temporary, { force: true });
  }
  console.log(`已写入 ${snapshotPath}（重开 pi 或 /reload 生效）`);
}
