import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import plan from "../extensions/commandcode-plan/index.ts";

const probe = fileURLToPath(new URL("../scripts/commandcode-plan-probe.mjs", import.meta.url));
const run = promisify(execFile);
const snapshot = JSON.stringify({
  version: 1, checkedAt: "2026-12-01T12:00:00Z", models: [{ id: "a", ok: true }, { id: "b", ok: false }],
});

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "pi-plan-"));
  const agent = join(home, "profile");
  await mkdir(agent);
  const path = join(agent, "commandcode-available.json");
  await writeFile(path, snapshot);
  t.after(() => rm(home, { recursive: true, force: true }));
  return { home, agent, path };
}

async function service(t) {
  const f = await fixture(t);
  const requests = [];
  const state = { status: 200, data: [{ id: "a" }, { id: "b" }] };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const model = body ? JSON.parse(body).model : undefined;
    requests.push({ model, auth: req.headers.authorization === "Bearer profile-test-key" });
    res.writeHead(model ? state.status : 200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(model ? {} : { data: state.data }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}/v1`;
  const env = {
    ...process.env, HOME: f.home, USERPROFILE: f.home, PI_CODING_AGENT_DIR: f.agent,
    COMMANDCODE_API_BASE: base, COMMAND_CODE_API_KEY: "profile-test-key",
    COMMANDCODE_MODELS_URL: `${base}/models?token=fixture`, COMMANDCODE_AVAILABLE_CACHE: f.path,
  };
  delete env.COMMANDCODE_API_KEY;
  const execute = (...args) => run(process.execPath, [probe, ...args], { env, cwd: f.home, timeout: 20_000 });
  return { ...f, requests, state, env, execute };
}

test("both --ids forms are targeted diagnostics and cannot replace the full snapshot", async (t) => {
  const f = await service(t);
  for (const args of [["--ids=a"], ["--ids", "a"]]) {
    f.requests.length = 0;
    await f.execute(...args);
    assert.deepEqual(f.requests.map((r) => r.model), [undefined, "a"]);
    assert.equal(await readFile(f.path, "utf8"), snapshot);
  }
  for (const args of [["--ids="], ["--ids"], ["--id=a"], ["--ids=a,missing"]]) {
    f.requests.length = 0;
    await assert.rejects(f.execute(...args));
    assert.ok(!f.requests.some((r) => r.model));
  }
});

test("empty, malformed and entirely failed probes keep the previous snapshot", async (t) => {
  const f = await service(t);
  for (const data of [[], [{ id: "a" }, {}], [{ id: "a" }, { id: "a" }], [{ id: "a" }]]) {
    f.state.data = data;
    f.state.status = 401;
    await assert.rejects(f.execute());
    assert.equal(await readFile(f.path, "utf8"), snapshot);
  }
});

test("probe follows the active profile, sends no catalog key and strips URL secrets", async (t) => {
  const f = await service(t);
  delete f.env.COMMAND_CODE_API_KEY;
  delete f.env.COMMANDCODE_AVAILABLE_CACHE;
  await writeFile(join(f.agent, "auth.json"), JSON.stringify({ commandcode: { type: "oauth", access: "profile-test-key" } }));
  await f.execute("--dry");
  assert.equal(await readFile(f.path, "utf8"), snapshot);
  assert.equal(f.requests[0].auth, false);
  assert.ok(f.requests.slice(1).every((r) => r.auth));
  await f.execute();
  const result = JSON.parse(await readFile(f.path, "utf8"));
  assert.deepEqual(result.totals, { available: 2, catalog: 2 });
  assert.doesNotMatch(result.source, /token/);
  f.env.COMMANDCODE_AVAILABLE_CACHE = join(f.agent, "nested", "new.json");
  await f.execute();
  assert.deepEqual(await readdir(join(f.agent, "nested")), ["new.json"]);
});

async function isolatedProfile(t) {
  const f = await fixture(t);
  const env = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in env)) delete process.env[key];
    Object.assign(process.env, env);
  });
  for (const key of Object.keys(process.env)) if (key.startsWith("COMMANDCODE_")) delete process.env[key];
  Object.assign(process.env, {
    HOME: f.home, USERPROFILE: f.home, PI_CODING_AGENT_DIR: f.agent, COMMAND_CODE_API_KEY: "test-only",
  });
  const cache = join(f.agent, "commandcode-models.json");
  const models = ["a", "b"].map((id) => ({
    id, name: id + " (CC)", api: "openai-responses", reasoning: false, contextWindow: 8000, maxTokens: 8000,
  }));
  await writeFile(cache, JSON.stringify({ version: 2, models }));
  return { ...f, cache };
}

test("Pi loader and bundled provider agree on the filtered offline catalog before and after refresh", async (t) => {
  const f = await isolatedProfile(t);
  process.env.PI_OFFLINE = "1";
  const fetch = globalThis.fetch;
  const network = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    if (String(url).startsWith("data:")) return fetch(url, opts);
    network.push(new URL(url).host);
    throw new Error("offline");
  });
  const { loadExtensions } = await import("../node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([
    fileURLToPath(new URL("../extensions/commandcode-plan/index.ts", import.meta.url)),
    fileURLToPath(new URL("../node_modules/pi-commandcode-provider/index.ts", import.meta.url)),
  ], f.home);
  assert.deepEqual(loaded.errors, []);
  const [filter, provider] = loaded.extensions;
  for (const handler of filter.handlers.get("session_start") ?? []) await handler();
  const notices = [];
  const ctx = { ui: { notify: (text) => notices.push(text) } };
  await provider.commands.get("commandcode-refresh").handler("", ctx);
  await filter.commands.get("commandcode-plan").handler("", ctx);
  assert.deepEqual(network, []);
  assert.equal(process.env.COMMANDCODE_MODELS_URL, undefined);
  const registrations = loaded.runtime.pendingProviderRegistrations.filter(({ name }) => name === "commandcode");
  assert.ok(registrations.length >= 2);
  for (const { config } of registrations) {
    assert.deepEqual(config.models.map(({ id, name }) => [id, name]), [["a", "a (CC)"]]);
  }
  assert.equal(JSON.parse(await readFile(f.cache, "utf8")).models[0].api, "openai-responses");
  assert.match(notices.at(-1), /离线/);
});

test("a failed online refresh filters the cache and restores an explicit URL after load", async (t) => {
  await isolatedProfile(t);
  process.env.PI_OFFLINE = "0";
  const official = "https://api.commandcode.ai/provider/v1/models";
  process.env.COMMANDCODE_MODELS_URL = official;
  const events = new Map();
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 502 }));
  await plan({ registerCommand() {}, on: (event, handler) => events.set(event, handler) });
  const url = process.env.COMMANDCODE_MODELS_URL;
  assert.ok(url?.startsWith("data:"));
  const catalog = JSON.parse(Buffer.from(url.split(",")[1], "base64").toString());
  assert.deepEqual(catalog.data.map((m) => m.id), ["a"]);
  await events.get("session_start")();
  assert.equal(process.env.COMMANDCODE_MODELS_URL, official);
});

test("plan list distinguishes missing IDs from rejections and detects a new snapshot", async (t) => {
  const f = await isolatedProfile(t);
  process.env.PI_OFFLINE = "1";
  const previous = JSON.parse(snapshot);
  previous.models.push({ id: "not-cached", ok: true });
  await writeFile(f.path, JSON.stringify(previous));
  const events = new Map();
  let command;
  await plan({ registerCommand: (_, cmd) => { command = cmd; }, on: (name, handler) => events.set(name, handler) });
  await events.get("session_start")();
  const notices = [];
  const ctx = { ui: { notify: (text) => notices.push(text) } };
  await command.handler("list", ctx);
  assert.match(notices[0], /本次过滤后模型：\n· a\n\n快照可用但本次目录缺失：\n· not-cached/);
  assert.match(notices[0], /不可用：\n· b/);
  await writeFile(f.path, JSON.stringify({ ...previous, checkedAt: "2026-12-02T12:00:00Z" }));
  await command.handler("", ctx);
  assert.match(notices.at(-1), /磁盘快照已更新.*reload/);
});

test("the slash command waits for the real probe to update the same profile", async (t) => {
  const f = await service(t);
  const old = { ...process.env };
  t.after(() => {
    for (const key of Object.keys(process.env)) if (!(key in old)) delete process.env[key];
    Object.assign(process.env, old);
  });
  Object.assign(process.env, f.env);
  const notices = [];
  let command;
  await plan({ registerCommand: (_, cmd) => { command = cmd; }, on() {} });
  const ctx = { ui: { notify: (text) => notices.push(text) } };
  await command.handler("refresh", ctx);
  assert.match(notices.at(-1), /快照已更新/);
  assert.deepEqual(JSON.parse(await readFile(f.path, "utf8")).totals, { available: 2, catalog: 2 });
  await command.handler("", ctx);
  assert.match(notices.at(-1), /可用 2 \/ 2/);
});
