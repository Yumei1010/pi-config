/** Opt-in live evaluation. Private memories/cases/results stay outside tracked source. */
import { readFile, writeFile, mkdir, mkdtemp } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { getAgentDir, ModelRuntime, ModelRegistry, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { loadExtensions } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js";
import { applyHttpProxySettings, configureHttpDispatcher } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/http-dispatcher.js";
import { maintainIndex } from "../extensions/project-memory/lib/maintenance.ts";
import { loadScopeView, buildIndex } from "../extensions/project-memory/lib/indexing.ts";
import { validateSlices } from "../extensions/project-memory/lib/semantic-slices.ts";
import { searchMemories, retrieveMemories } from "../extensions/project-memory/lib/retrieval.ts";
import { databasePath } from "../extensions/project-memory/lib/store.ts";
import { DatabaseSync } from "node:sqlite";

const args = process.argv.slice(2);
const argument = (name) => args[args.indexOf(name) + 1];
if (!args.includes("--live") || !args.includes("--cases") || !args.includes("--output")) {
  throw new Error("Usage: node scripts/eval-project-memory.mjs --live --cases <private-cases.json> --output <private-report.json>");
}
const casesFile = resolve(argument("--cases"));
const output = resolve(argument("--output"));
const cases = JSON.parse(await readFile(casesFile, "utf8"));
const reuse = args.includes("--reuse-index") ? JSON.parse(await readFile(resolve(argument("--reuse-index")), "utf8")) : undefined;
if (reuse && reuse.casesSha256 !== fingerprintCases(cases)) throw new Error("Cannot reuse indexes with a different frozen question set");
function fingerprintCases(value) { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }
const originalAgent = getAgentDir();
const settings = JSON.parse(await readFile(join(originalAgent, "settings.json"), "utf8"));
const sandbox = await mkdtemp(join(tmpdir(), "pi-memory-live-"));
const agentDir = join(sandbox, "agent");
await mkdir(agentDir);
const fingerprint = (text) => createHash("sha256").update(text).digest("hex");

// Fix the questions and validate their evidence before making any model request.
const sources = [];
for (const project of cases.projects) {
  const text = await readFile(project.source, "utf8");
  for (const query of project.queries) {
    if (query.expected && !new RegExp(query.expected, "i").test(text)) throw new Error(`Missing evidence: ${project.name}/${query.id}`);
  }
  sources.push({ ...project, text, sha256: fingerprint(text) });
}
console.log(JSON.stringify({ phase: "cases-frozen", projects: sources.length, queries: sources.reduce((n, p) => n + p.queries.length, 0), casesSha256: fingerprint(JSON.stringify(cases)) }));
applyHttpProxySettings(settings.httpProxy);
configureHttpDispatcher();
const modelRuntime = await ModelRuntime.create({ authPath: join(originalAgent, "auth.json"), modelsPath: join(originalAgent, "models.json"),
  modelsStorePath: join(sandbox, "models-store.json"), allowModelNetwork: false });
const registry = new ModelRegistry(modelRuntime);
const extensionRuntime = createExtensionRuntime();
extensionRuntime.registerProvider = (name, config) => registry.registerProvider(name, config);
extensionRuntime.registerNativeProvider = (provider) => registry.registerProvider(provider);

// Freeze the cached catalog and keep provider refresh/cache writes inside the sandbox.
const cached = JSON.parse(await readFile(join(originalAgent, "commandcode-models.json"), "utf8"));
const cachePath = join(sandbox, "commandcode-models.json");
await writeFile(cachePath, JSON.stringify(cached));
process.env.COMMANDCODE_MODELS_CACHE = cachePath;
process.env.COMMANDCODE_MODELS_URL = `data:application/json;base64,${Buffer.from(JSON.stringify({ data: cached.models.map((m) => ({
  id: m.id, name: m.name, context_length: m.contextWindow,
  supported_endpoints: m.api === "openai-responses" ? ["/responses"] : ["/chat/completions"],
})) })).toString("base64")}`;
const loaded = await loadExtensions([resolve("node_modules/pi-commandcode-provider/index.ts")], process.cwd(), undefined, extensionRuntime);
if (loaded.errors.length) throw new Error("Command Code provider failed to load");
const model = registry.find(settings.defaultProvider, settings.defaultModel);
if (!model) throw new Error("Configured default model unavailable; no silent model substitution");
console.log(JSON.stringify({ phase: "model-ready", provider: model.provider, model: model.id }));
process.env.PI_CODING_AGENT_DIR = agentDir;
await writeFile(join(agentDir, "memory-rag.json"), '{"mode":"agent"}');

const report = { createdAt: new Date().toISOString(), casesSha256: fingerprint(JSON.stringify(cases)),
  provider: model.provider, model: model.id, sandbox, status: "running", projects: [], calls: [] };
let activeProject;
const ctx = { model, modelRegistry: {
  complete: async (selected, context, options) => {
    const at = performance.now();
    console.log(JSON.stringify({ phase: "request-start", project: activeProject, items: context.messages[0].content.split("\n").length }));
    const result = await registry.complete(selected, context, options);
    const text = result.content.filter((p) => p.type === "text").map((p) => p.text).join("\n");
    const entry = { project: activeProject, durationMs: Math.round(performance.now() - at), stopReason: result.stopReason,
      usage: result.usage, response: text };
    report.calls.push(entry);
    await writeFile(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ phase: "request-end", project: activeProject, durationMs: entry.durationMs, stopReason: result.stopReason, characters: text.length }));
    if (result.stopReason === "error" || result.stopReason === "aborted") throw new Error("Live provider returned an unsuccessful response");
    return result;
  },
} };

async function evaluate(cwd, questions) {
  const rows = [];
  for (const question of questions) {
    const at = performance.now();
    const hits = await searchMemories(cwd, question.query, ["project"]);
    const injected = await retrieveMemories(cwd, question.query);
    const match = question.expected ? new RegExp(question.expected, "i") : undefined;
    const rank = match ? hits.findIndex((hit) => match.test(hit.text)) + 1 : undefined;
    rows.push({ ...question, rank: rank || null, hitAt5: match ? rank > 0 && rank <= 5 : null,
      injectedHit: match ? injected.hits.some((hit) => match.test(hit.text)) : null,
      returned: hits.length, injectionCharacters: injected.block.length, durationMs: Math.round(performance.now() - at),
      top5: hits.slice(0, 5).map((hit) => ({ text: hit.text, section: hit.section, score: hit.score })) });
  }
  const positives = rows.filter((r) => r.expected);
  const negatives = rows.filter((r) => !r.expected);
  return { hitAt5: positives.filter((r) => r.hitAt5).length, positives: positives.length,
    mrrAt5: positives.reduce((n, r) => n + (r.rank && r.rank <= 5 ? 1 / r.rank : 0), 0) / positives.length,
    injectedHits: positives.filter((r) => r.injectedHit).length,
    emptyNegatives: negatives.filter((r) => r.returned === 0).length, negatives: negatives.length, rows };
}

await mkdir(resolve(output, ".."), { recursive: true });
try {
  for (const source of sources) {
    activeProject = source.name;
    const cwd = join(sandbox, source.name);
    await mkdir(join(cwd, ".pi"), { recursive: true });
    const file = join(cwd, ".pi/memory.md");
    await writeFile(file, source.text);
    const baselineView = await loadScopeView(cwd, "project");
    const baseline = await evaluate(cwd, source.queries);
    const entry = { name: source.name, source: source.source, sha256: source.sha256,
      characters: source.text.length, baseChunks: baselineView.index.chunks.length, baseline };
    report.projects.push(entry);
    console.log(JSON.stringify({ phase: "baseline", project: source.name, chunks: entry.baseChunks, hitAt5: baseline.hitAt5, positives: baseline.positives }));
    const prior = reuse?.projects.find((project) => project.name === source.name && project.sha256 === source.sha256);
    if (prior) {
      await writeFile(join(cwd, ".pi/memory.index.json"), await readFile(join(reuse.sandbox, source.name, ".pi/memory.index.json")));
      entry.priorIndexingMs = prior.indexingMs;
      entry.reusedIndexFrom = resolve(argument("--reuse-index"));
    }
    const at = performance.now();
    entry.maintenance = await maintainIndex(ctx, cwd, { scope: "project", maxBatches: Number.POSITIVE_INFINITY });
    entry.indexingMs = Math.round(performance.now() - at);
    entry.cumulativeIndexingMs = (entry.priorIndexingMs ?? 0) + entry.indexingMs;
    const current = await loadScopeView(cwd, "project");
    entry.chunksAfter = current.index.chunks.length;
    entry.processedBases = Object.keys(current.index.slicePlans ?? {}).length;
    entry.splitBases = Object.values(current.index.slicePlans ?? {}).filter((plan) => plan.length > 1).length;
    entry.allProcessedRangesValid = buildIndex("project", file, source.text, null).chunks.every((base) => {
      const plan = current.index.slicePlans?.[base.id];
      return !plan || Boolean(validateSlices(base.text, plan));
    });
    entry.sourceUnchanged = fingerprint(await readFile(source.source, "utf8")) === source.sha256;
    entry.copyUnchanged = await readFile(file, "utf8") === source.text;
    const db = new DatabaseSync(databasePath(file));
    try { entry.database = { chunks: db.prepare("SELECT count(*) AS n FROM chunks").get().n,
      vectors: db.prepare("SELECT count(*) AS n FROM embeddings").get().n }; } finally { db.close(); }
    entry.after = await evaluate(cwd, source.queries);
    await writeFile(output, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ phase: "project-end", project: source.name, maintenance: entry.maintenance,
      processedBases: entry.processedBases, splitBases: entry.splitBases, before: baseline.hitAt5, after: entry.after.hitAt5,
      injectedBefore: baseline.injectedHits, injectedAfter: entry.after.injectedHits, indexingMs: entry.indexingMs }));
    if (entry.maintenance.error || entry.maintenance.pending > 0) { report.status = "partial"; process.exitCode = 1; break; }
  }
  if (report.status === "running") report.status = "completed";
} finally {
  for (const extension of loaded.extensions) for (const handler of extension.handlers.get("session_shutdown") ?? []) await handler({}, {});
  await modelRuntime.settleCredentialWrites();
  await writeFile(output, JSON.stringify(report, null, 2));
}
console.log(JSON.stringify({ phase: "complete", report: output, requests: report.calls.length }));
