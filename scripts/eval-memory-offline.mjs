// Replay retrieval only. All writes and Pi configuration are confined to a temporary directory.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const sha = (text) => createHash("sha256").update(text).digest("hex");
const json = async (path) => JSON.parse(await readFile(path, "utf8"));

// Never follow source paths supplied by a report. Require a local, matching historical blob.
function historicalText(archive, project) {
  if (!project.name || /[\\/\0]/.test(project.name) || /^\.{1,2}$/.test(project.name)) throw new Error("Invalid project name");
  const path = `projects/${project.name}/memory.md`;
  const git = (...args) => execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: archive, encoding: "utf8", stdio: "pipe", windowsHide: true,
    env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  for (const commit of git("log", "--all", "--format=%H", "--", path).trim().split(/\r?\n/).filter(Boolean)) {
    let raw;
    try { raw = git("cat-file", "blob", commit + ":" + path); } catch { continue; }
    for (const value of [raw, raw.replace(/\r\n/g, "\n"), raw.replace(/\r?\n/g, "\r\n")]) {
      if (sha(value) === project.sha256) return value;
    }
  }
  throw new Error("No archived source matches the recorded SHA-256");
}

async function casesFromReport(options, parseResponse) {
  const report = await json(options.report);
  if (report.status !== "completed" || !options.archive) throw new Error("Pass a completed --report and local --archive");
  const reports = [...await Promise.all(options.prior.map(json)), report];
  if (reports.some((r) => r.casesSha256 !== report.casesSha256)) throw new Error("Question fingerprints differ");
  return report.projects.map((project) => {
    const annotations = new Map();
    for (const r of reports) {
      if (!r.projects.some((v) => v.name === project.name && v.sha256 === project.sha256)) continue;
      for (const call of r.calls) {
        if (call.project !== project.name || call.stopReason !== "stop") continue;
        for (const [id, note] of parseResponse(call.response)) annotations.set(id, note);
      }
    }
    return { text: historicalText(options.archive, project), annotations, queries: project.baseline.rows,
      recorded: { bm25: project.baseline.rows, enriched: project.after.rows } };
  });
}

async function syntheticCases() {
  const source = await json(new URL("./fixtures/memory-retrieval.json", import.meta.url));
  const annotations = new Map(source.facts.map(([text, kw]) => [sha("project:notes:" + text), { kw: kw.split(" "), summary: "" }]));
  return [{ text: "## 备注 (notes)\n" + source.facts.map(([t]) => "- " + t).join("\n"), annotations,
    queries: source.queries.map(([query, expected]) => ({ query, expected })), vectors: source.vectors }];
}

function metrics(rows) {
  const pos = rows.filter((r) => r.expected), neg = rows.filter((r) => !r.expected);
  const mrr = pos.reduce((sum, r) => sum + (r.rank && r.rank <= 5 ? 1 / r.rank : 0), 0) / (pos.length || 1);
  return { positives: pos.length, hitAt1: pos.filter((r) => r.rank === 1).length,
    hitAt5: pos.filter((r) => r.rank && r.rank <= 5).length, mrrAt5: +mrr.toFixed(4),
    injectedHits: pos.filter((r) => r.injectedHit).length, negatives: neg.length, emptyNegatives: neg.filter((r) => !r.returned).length,
    positiveInjectionsWithoutAnswer: pos.filter((r) => !r.injectedHit && r.injectionCharacters > 0).length,
    ...(rows[0]?.tokens === undefined ? {} : { visible: pos.filter((r) => r.visible).length, maxTokens: Math.max(...rows.map((r) => r.tokens)),
      maxCharacters: Math.max(...rows.map((r) => r.injectionCharacters)), emptyInjections: neg.filter((r) => !r.injectionCharacters).length }) };
}

export async function evaluateOffline(options = { prior: [] }) {
  const root = await mkdtemp(join(tmpdir(), "pi-offline-"));
  const prevAgent = process.env.PI_CODING_AGENT_DIR, previousFetch = globalThis.fetch;
  const agent = join(root, "agent");
  process.env.PI_CODING_AGENT_DIR = agent;
  globalThis.fetch = async () => { throw new Error("Network disabled"); };
  try {
    await mkdir(agent);
    const { maintainIndex } = await import("../extensions/project-memory/lib/maintenance.ts");
    const { parseResponse } = await import("../extensions/project-memory/lib/enrichment.ts");
    const { retrieveMemories, searchMemories } = await import("../extensions/project-memory/lib/retrieval.ts");
    const cases = options.report ? await casesFromReport(options, parseResponse) : await syntheticCases();
    const rows = {};
    let entries = 0;
    for (const [idx, data] of cases.entries()) {
      const cwd = join(root, String(idx)), file = join(cwd, ".pi", "memory.md");
      await mkdir(join(cwd, ".pi"), { recursive: true });
      await writeFile(file, data.text);
      for (const [name, recorded] of Object.entries(data.recorded ?? {})) {
        (rows["previous_" + name] ??= []).push(...recorded);
      }
      const evaluate = async (name) => {
        for (const { query, expected } of data.queries) {
          const hits = await searchMemories(cwd, query, ["project"]);
          const result = await retrieveMemories(cwd, query);
          const match = expected && new RegExp(expected, "i");
          const rank = match && hits.findIndex((h) => match.test(h.text)) + 1;
          (rows[name] ??= []).push({ expected: !!expected, rank: rank || null, returned: hits.length,
            injectedHit: match && result.hits.some((h) => match.test(h.text)), visible: match && match.test(result.block),
            tokens: result.tokens, injectionCharacters: result.block.length });
        }
      };
      await evaluate("bm25");
      const stub = { model: { id: "replay", provider: "offline" }, modelRegistry: {
        complete: async (_, context) => {
          const output = context.messages[0].content.split("\n").map((line) => {
            const id = line.split("\t")[0];
            if (!data.annotations.has(id)) throw new Error("Missing replay annotation");
            return { id, ...data.annotations.get(id) };
          });
          return { stopReason: "stop", content: [{ type: "text", text: JSON.stringify(output) }] };
        },
      } };
      const result = await maintainIndex(stub, cwd, { scope: "project", maxBatches: Infinity });
      if (result.pending || result.error) throw new Error("Replay incomplete, supply all --prior reports for the same questions");
      entries += result.enriched;
      await evaluate("enriched");
      if (data.vectors) {
        // Deterministic synthetic directions only. These exercise RRF, not the quality of a real embedding model.
        const dimensions = data.vectors.length + 1;
        await writeFile(join(agent, "memory-rag.json"), JSON.stringify({
          mode: "vector", enabled: true, model: "mock", dimensions, endpoint: "http://offline.invalid/embeddings", minSimilarity: 0.8,
        }));
        globalThis.fetch = async (_, { body }) => Response.json({ data: JSON.parse(body).input.map((text, index) => {
          const direction = data.vectors.findIndex(([a, b]) => text.includes(a) || text === b);
          const sign = direction >= 0 || text.includes("章节 ") ? 1 : -1;
          return { index, embedding: Array.from({ length: dimensions }, (_, i) => i === direction + 1 ? sign : 0) };
        }) });
        const indexed = await maintainIndex(stub, cwd, { scope: "project", maxBatches: Infinity });
        if (indexed.error || indexed.pending || !indexed.enriched) throw new Error("Mock embedding failed");
        await evaluate("mockHybrid");
      }
      if (sha(await readFile(file, "utf8")) !== sha(data.text)) throw new Error("Source changed during evaluation");
    }
    const summary = Object.fromEntries(Object.entries(rows).map(([key, values]) => [key, metrics(values)]));
    const changes = {};
    if (options.report) {
      for (const key of ["bm25", "enriched"]) {
        const changed = rows[key].flatMap((r, i) => {
          const old = rows["previous_" + key][i];
          if (old.rank === r.rank && !!old.returned === !!r.returned && !!old.injectedHit === !!r.injectedHit &&
              !!old.injectionCharacters === !!r.injectionCharacters) return [];
          return [{ n: i + 1, previousRank: old.rank, currentRank: r.rank, injected: !!r.injectedHit,
            emptySearch: !r.returned, emptyInjection: !r.injectionCharacters }];
        });
        changes[key] = changed;
      }
    }
    return { projects: cases.length, entries, ...summary, ...options.report && { changes } };
  } finally {
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    globalThis.fetch = previousFetch;
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const options = { prior: [] };
  for (let i = 2; i < process.argv.length; i += 2) {
    const [flag, value] = process.argv.slice(i, i + 2);
    if (!value || !["--prior", "--report", "--archive"].includes(flag)) throw new Error("Use --report <JSON> --archive <local repo> [--prior <JSON>]");
    if (flag === "--prior") options.prior.push(value);
    else options[flag.slice(2)] = value;
  }
  console.log(JSON.stringify(await evaluateOffline(options), null, 2));
}
