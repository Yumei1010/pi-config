import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import autoName from "../extensions/session-auto-name/index.ts";
import statusline from "../extensions/minimal-statusline/index.ts";
import memory from "../extensions/project-memory/index.ts";
import plan from "../extensions/commandcode-plan/index.ts";
import providerSwitch from "../extensions/provider-switch/index.ts";
import chinese from "../extensions/command-chinese/index.ts";

function harness() {
  const handlers = new Map();
  const commands = new Map();
  const notifications = [];
  const statuses = new Map();
  let name;
  const pi = {
    on: (event, handler) => handlers.set(event, handler),
    registerCommand: (name, command) => commands.set(name, command),
    registerTool() {}, registerProvider() {},
    getCommands: () => [], events: { emit() {} },
    getSessionName: () => name, setSessionName: (value) => { name = value; },
  };
  const ctx = {
    cwd: "", model: { id: "test", name: "Test", contextWindow: 1000 },
    modelRegistry: {},
    sessionManager: { getSessionId: () => "session-1", getEntries: () => [] },
    getContextUsage: () => ({ percent: 10 }),
    ui: {
      notify: (text) => notifications.push(text),
      setStatus: (key, text) => statuses.set(key, text),
      theme: { fg: (_color, text) => text }, addAutocompleteProvider() {},
    },
  };
  return { pi, ctx, commands, notifications, statuses, emit: (event, data = {}) => handlers.get(event)?.(data, ctx) };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

async function sandbox(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-config-test-"));
  const old = { ...process.env };
  process.env.PI_CODING_AGENT_DIR = dir;
  delete process.env.PI_OFFLINE;
  delete process.env.COMMANDCODE_MODELS_URL;
  delete process.env.COMMANDCODE_MODELS_CACHE;
  delete process.env.COMMANDCODE_AVAILABLE_CACHE;
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("automatic naming preserves a manual title set while the request is pending", async () => {
  const h = harness();
  let finish;
  h.ctx.modelRegistry.complete = () => new Promise((resolve) => { finish = resolve; });
  autoName(h.pi);
  h.emit("session_start");
  await h.emit("before_agent_start", { messageType: "user", prompt: "test" });
  h.pi.setSessionName("manual");
  finish({ content: [{ type: "text", text: "generated" }] });
  await tick();
  assert.equal(h.pi.getSessionName(), "manual");
});

test("automatic naming cancels stale sessions and names the new session", async () => {
  const h = harness();
  const requests = [];
  h.ctx.modelRegistry.complete = (_model, _context, options) => new Promise((resolve) => requests.push({ resolve, options }));
  autoName(h.pi);
  h.emit("session_start");
  await h.emit("before_agent_start", { messageType: "custom" });
  assert.equal(requests.length, 0);
  await h.emit("before_agent_start", { messageType: "user", prompt: "old" });
  h.emit("session_start");
  assert.equal(requests[0].options.signal.aborted, true);
  await h.emit("before_agent_start", { messageType: "user", prompt: "new" });
  requests[0].resolve({ content: [{ type: "text", text: "stale" }] });
  await tick();
  assert.equal(h.pi.getSessionName(), undefined);
  requests[1].resolve({ content: [{ type: "text", text: "新\n标题" }] });
  await tick();
  assert.equal(h.pi.getSessionName(), "新 标题");
});

test("automatic naming does not retry a failed request", async () => {
  const h = harness();
  let calls = 0;
  h.ctx.modelRegistry.complete = async () => { calls++; throw new Error("offline"); };
  autoName(h.pi);
  h.emit("session_start");
  await h.emit("before_agent_start", { messageType: "user", prompt: "first" });
  await tick();
  await h.emit("before_agent_start", { messageType: "user", prompt: "second" });
  assert.equal(calls, 1);
});

test("statusline clears stale cache hit rates and updates on model changes", () => {
  const h = harness();
  const usage = { input: 0, output: 0, cacheRead: 100, cacheWrite: 0, cost: { total: 0 } };
  const entries = [{ type: "message", message: { role: "assistant", usage } }];
  h.ctx.sessionManager.getEntries = () => entries;
  statusline(h.pi);
  h.emit("session_start");
  assert.equal(h.statuses.get("s5"), "缓存命中 100.0%");
  entries.push({ type: "message", message: { role: "assistant", usage: { ...usage, cacheRead: 0 } } });
  h.emit("agent_end");
  assert.equal(h.statuses.get("s5"), "缓存命中 --");
  h.ctx.model.name = "Changed";
  h.emit("model_select");
  assert.equal(h.statuses.get("s1"), "Changed");
});

test("forced memory indexing processes all batches exactly once", async (t) => {
  const dir = await sandbox(t);
  const h = harness();
  h.ctx.cwd = dir;
  await mkdir(join(dir, ".pi"));
  await writeFile(join(dir, ".pi/memory.md"), "## 备注 (notes)\n\n" + Array.from({ length: 85 }, (_, i) => `- 记忆条目 ${i}`).join("\n"));
  const requested = [];
  h.ctx.modelRegistry.complete = async (_model, context) => {
    const ids = context.messages[0].content.split("\n").filter((line) => line.includes("\t")).map((line) => line.split("\t")[0]);
    requested.push(...ids);
    return { content: [{ type: "text", text: JSON.stringify(ids.map((id) => ({ id, kw: ["记忆"], summary: "摘要" }))) }] };
  };
  memory(h.pi);
  await h.commands.get("memory").handler("index force", h.ctx);
  assert.equal(requested.length, 85);
  assert.equal(new Set(requested).size, 85);
  const index = JSON.parse(await readFile(join(dir, ".pi/memory.index.json"), "utf8"));
  assert.equal(index.chunks.filter((c) => c.enriched).length, 85);
});

test("memory change tracking excludes failed writes, config files and external paths", async (t) => {
  const dir = await sandbox(t);
  const h = harness();
  h.ctx.cwd = dir;
  h.ctx.model = undefined;
  memory(h.pi);
  for (const [path, isError] of [["failed.ts", true], [".pi/memory.md", false], ["../outside.ts", false], ["..valid.ts", false], ["src/main.ts", false]]) {
    h.emit("tool_result", { toolName: "write", input: { path }, isError });
  }
  await h.emit("agent_settled");
  const changes = JSON.parse(await readFile(join(dir, ".pi/changes.json"), "utf8"));
  assert.deepEqual(changes.map((c) => c.path).sort(), ["..valid.ts", "src/main.ts"]);
});

test("plan reload uses a changed snapshot and rejects malformed snapshots", async (t) => {
  const dir = await sandbox(t);
  process.env.COMMANDCODE_MODELS_CACHE = join(dir, "nested/models.json");
  t.mock.method(globalThis, "fetch", async () => Response.json({ data: ["a", "b"].map((id) => ({ id, name: id, context_length: 1000 })) }));
  const snapshot = (models) => writeFile(join(dir, "commandcode-available.json"), JSON.stringify({ version: 1, checkedAt: new Date().toISOString(), models }));
  await snapshot([{ id: "a", ok: true }]);
  await plan(harness().pi);
  await snapshot([{ id: "b", ok: true }]);
  await plan(harness().pi);
  const cached = JSON.parse(await readFile(process.env.COMMANDCODE_MODELS_CACHE, "utf8"));
  assert.deepEqual(cached.models.map((m) => m.id), ["b"]);
  await snapshot([{ id: "a", ok: "false" }]);
  const h = harness();
  await plan(h.pi);
  await h.commands.get("commandcode-plan").handler("", h.ctx);
  assert.match(h.notifications[0], /快照格式不合法/);
});

test("plan leaves an externally configured model endpoint unchanged", async (t) => {
  await sandbox(t);
  process.env.COMMANDCODE_MODELS_URL = "https://example.test/models";
  t.mock.method(globalThis, "fetch", async () => { assert.fail("must not fetch a custom endpoint"); });
  await plan(harness().pi);
  assert.equal(process.env.COMMANDCODE_MODELS_URL, "https://example.test/models");
});

test("health checks run concurrently and do not expose credentials or obsolete cookie warnings", async (t) => {
  await sandbox(t);
  const secret = "test-secret-123456789";
  const h = harness();
  h.ctx.modelRegistry.getAll = () => [];
  h.ctx.modelRegistry.getProviderAuthStatus = () => ({ configured: true, source: "stored" });
  h.ctx.modelRegistry.getApiKeyForProvider = async () => secret;
  providerSwitch(h.pi);
  const pending = [];
  t.mock.method(globalThis, "fetch", () => new Promise((resolve) => pending.push(resolve)));
  const check = h.commands.get("health").handler("", h.ctx);
  for (let i = 0; i < 200 && pending.length < 3; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const count = pending.length;
  pending.forEach((resolve) => resolve(new Response("{}")));
  assert.equal(count, 3);
  await check;
  assert.doesNotMatch(h.notifications[0], /test-sec|cookie/);
  assert.match(h.notifications[0], /不代表凭据或套餐可推理/);
});

test("Chinese command mappings are isolated between projects and validate values", async (t) => {
  const dir = await sandbox(t);
  const h = harness();
  h.pi.getCommands = () => [{ name: "custom", source: "extension", description: "English" }];
  const descriptions = [];
  h.ctx.ui.addAutocompleteProvider = (factory) => descriptions.push(factory({
    getSuggestions: async () => ({ items: [{ value: "/custom", description: "English" }] }),
  }));
  chinese(h.pi);
  for (const [project, mapping] of [["a", { custom: "项目甲" }], ["b", { custom: 123 }]]) {
    h.ctx.cwd = join(dir, project);
    await mkdir(join(h.ctx.cwd, ".pi"), { recursive: true });
    await writeFile(join(h.ctx.cwd, ".pi/command-cn-map.json"), JSON.stringify(mapping));
    h.emit("session_start");
    await h.commands.get("all").handler("", h.ctx);
    const suggestions = await descriptions.at(-1).getSuggestions(["/custom"], 0, 7);
    assert.equal(suggestions.items[0].description, project === "a" ? "项目甲" : "English");
  }
  const suggest = (provider) => provider.getSuggestions(["/custom"], 0, 7);
  const latest = await suggest(descriptions.at(-1));
  assert.equal(latest.items[0].description, "English");
  h.emit("session_shutdown");
});
