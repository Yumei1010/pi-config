import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import chinese from "../extensions/command-chinese/index.ts";
import projectMemory from "../extensions/project-memory/index.ts";
import providerSwitch from "../extensions/provider-switch/index.ts";

// Pi doesn't expose interactive built-ins through pi.getCommands(). Check the pinned
// host's own table here so a future version change can't silently stale /all.
const { BUILTIN_SLASH_COMMANDS } = await import(
  new URL("./core/slash-commands.js", import.meta.resolve("@earendil-works/pi-coding-agent"))
);

async function session(t, commands = [], mapping = {}) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-command-chinese-"));
  const handlers = new Map();
  const notices = [];
  const updates = [];
  const base = new CombinedAutocompleteProvider([...BUILTIN_SLASH_COMMANDS, ...commands], cwd);
  let provider, all;
  const ctx = {
    cwd,
    ui: {
      notify: (text) => notices.push(text),
      addAutocompleteProvider: (wrap) => { provider = wrap(base); },
    },
  };
  chinese({
    on: (name, handler) => handlers.set(name, handler),
    getCommands: () => commands.map((cmd) => ({ source: "extension", ...cmd })),
    registerCommand: (name, cmd) => { if (name === "all") all = cmd.handler; },
    events: { emit: (name, data) => updates.push({ name, data }) },
  });
  t.after(async () => {
    handlers.get("session_shutdown")({}, ctx);
    await rm(cwd, { recursive: true, force: true });
  });
  await mkdir(join(cwd, ".pi"));
  await writeFile(join(cwd, ".pi/command-cn-map.json"), JSON.stringify(mapping));
  await handlers.get("session_start")({}, ctx);
  await handlers.get("resources_discover")({}, ctx);
  await all("", ctx);
  const suggest = (line, options = {}, col = line.length) =>
    provider.getSuggestions([line], 0, col, { signal: new AbortController().signal, ...options });
  return { base, provider, suggest, report: notices.at(-1), updates };
}

test("Chinese command list matches Pi's built-ins and preserves hints, tags and insertion", async (t) => {
  const { suggest, provider, report } = await session(t, [
    { name: "plan", description: "[u:npm:@narumitw/pi-plan-mode] Plan mode" },
  ]);
  const names = [...report.split("▍扩展指令")[0].matchAll(/^  \/(\S+) — /gm)].map((m) => m[1]);
  assert.deepEqual(names.sort(), BUILTIN_SLASH_COMMANDS.map((cmd) => cmd.name).sort());
  const { items, prefix } = await suggest(" /mo extra", {}, 4);
  const model = items.find((item) => item.value === "model");
  assert.match(model.description, /<provider\/model> — 切换模型/);
  assert.deepEqual(provider.applyCompletion([" /mo"], 0, 4, model, prefix).lines, [" /model "]);
  const plan = (await suggest("/plan")).items.find((item) => item.value === "plan");
  assert.match(plan.description, /计划模式/);
  assert.match(plan.description, /\[u:npm:@narumitw\/pi-plan-mode\]/);
});

test("argument translation is scoped to the command and never changes file or custom completions", async (t) => {
  const argumentsFor = (...words) => () => words.map((value) => ({ value, label: value }));
  const registered = [];
  // Use the plugins' actual argument lists without starting sessions or resolving credentials.
  const pi = {
    registerCommand: (name, cmd) => registered.push({ name, ...cmd }),
    registerProvider() {}, registerTool() {}, on() {},
  };
  projectMemory(pi);
  providerSwitch(pi);
  const { suggest, base, report } = await session(t, [
    ...registered,
    { name: "commandcode-plan", getArgumentCompletions: argumentsFor("refresh", "list") },
    { name: "other", getArgumentCompletions: argumentsFor("model", "search") },
  ]);
  const memory = Object.fromEntries((await suggest("/memory ")).items.map((item) => [item.value, item.description]));
  assert.match(memory.search, /检索.*记忆/);
  assert.match(memory.index, /索引/);
  assert.match(memory.compact, /压缩.*记忆/);
  assert.match(memory["cloud push"], /推送.*云端/);
  for (const command of ["memory", "switch", "commandcode-plan"]) {
    for (const item of (await suggest(`/${command} `)).items) {
      assert.match(item.description, /\p{Script=Han}/u, `${command} ${item.value}`);
      assert.ok(report.includes(`${item.value} — ${item.description}`));
    }
  }
  for (const item of (await suggest("/other ")).items) assert.equal(item.description, undefined);
  const custom = { prefix: "#", items: [{ value: "model", label: "file", description: "source" }] };
  base.getSuggestions = async () => custom;
  for (const line of ["#", "/memory #", "see #"]) assert.strictEqual(await suggest(line), custom);
  assert.strictEqual(await suggest("/model", { force: true }), custom);
});

test("MCP connection details win over the action label across Pi resource formats", async (t) => {
  const descriptions = ["connected · 1 tool · resources", "connected · 0 tools · 5 resources",
    "failed: handshake", "unknown state", "needs sign-in"];
  const { suggest } = await session(t, [{
    name: "mcp",
    getArgumentCompletions: (prefix) => prefix
      ? descriptions.map((description, i) => ({ value: `reconnect s${i}`, label: `s${i}`, description }))
      : [{ value: "reconnect ", label: "reconnect" }],
  }]);
  assert.match((await suggest("/mcp ")).items[0].description, /重连/);
  assert.deepEqual((await suggest("/mcp reconnect ")).items.map((item) => item.description), [
    "已连接 · 1 个工具 · 支持资源", "已连接 · 0 个工具 · 5 个资源",
    "连接失败：handshake", "unknown state", "需要登录",
  ]);
});

test("session discovery emits once and keeps invocation-specific translations separate", async (t) => {
  const { suggest, report, updates } = await session(t, [
    { name: "foo:1", description: "中文一" },
    { name: "foo:2", description: "English" },
    { name: "plan:1", description: "Plan mode" },
    { name: "plan:2", description: "Prepare a meal" },
    { name: "skill:plan", source: "skill", description: "Plan a trip" },
    { name: "constructor", description: "English" },
  ], { "foo:2": "中文二", "plan:2": "准备餐食", "skill:plan": "旅行规划", constructor: "构造器" });
  assert.equal(updates.length, 1);
  assert.deepEqual(updates[0].data.untranslated, []);
  const { items } = await suggest("/");
  for (const [name, text] of [
    ["foo:1", "中文一"], ["foo:2", "中文二"], ["plan:1", "计划模式"], ["plan:2", "准备餐食"],
    ["skill:plan", "旅行规划"], ["constructor", "构造器"],
  ]) {
    assert.equal(items.find((item) => item.value === name).description, text);
    assert.ok(report.includes(`/${name} — ${text}`));
  }
});
