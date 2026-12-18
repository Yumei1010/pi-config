import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import providerSwitch from "../extensions/provider-switch/index.ts";

function setup(available) {
  const commands = new Map();
  const notifications = [];
  const selected = [];
  providerSwitch({
    registerProvider() {},
    registerCommand: (name, command) => commands.set(name, command),
    setModel: async (model) => { selected.push(model); return true; },
  });
  const ctx = {
    modelRegistry: {
      getAll: () => available,
      getAvailable: () => available,
      find: (provider, id) => available.find((m) => m.provider === provider && m.id === id),
    },
    ui: { notify: (text) => notifications.push(text) },
  };
  return { ctx, selected, notifications, commands, run: (arg) => commands.get("switch").handler(arg, ctx) };
}

test("switch menu follows the current plan and registry, including nested Command Code IDs", async () => {
  const cc = { provider: "commandcode", id: "deepseek/flash", name: "Flash" };
  const go = { provider: "opencode-go", id: "new", name: "New Go" };
  const other = { provider: "other", id: "extra", name: "Extra" };
  const models = [cc, other, go];
  const h = setup(models);
  h.ctx.ui.select = async (_title, labels) => {
    assert.deepEqual(labels.map((label) => label.split(" ")[0]).sort(), ["commandcode/deepseek/flash", "opencode-go/new"]);
    return labels.find((label) => label.startsWith("commandcode/"));
  };
  await h.run("");
  await h.run("commandcode/deepseek/flash");
  await h.run("other/extra");
  models.splice(0, models.length, other);
  h.ctx.ui.select = () => assert.fail("no available models");
  await h.run("");
  assert.deepEqual(h.selected, [cc, cc, other]);
  assert.match(h.notifications.at(-1), /没有可用/);
});

test("switch alias completions and selection use the same defaults and fallbacks", async () => {
  const go = { provider: "opencode-go", id: "renamed" };
  const ds = { provider: "deepseek", id: "deepseek-flash" };
  const cc = { provider: "commandcode", id: "claude-sonnet-5" };
  const h = setup([{ provider: "deepseek", id: "other" }, { provider: "commandcode", id: "other" }, go, ds, cc]);
  const values = h.commands.get("switch").getArgumentCompletions("").map((c) => c.value);
  for (const arg of ["ds", "deepseek", "go", "opencode", "opencode-go", "cc", "cco", "cc-oauth", "commandcode"]) {
    assert.ok(values.includes(arg), arg);
    await h.run(arg);
  }
  assert.deepEqual(h.selected, [ds, ds, go, go, go, cc, cc, cc, cc]);
});

async function isolateHealth(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-health-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
}

test("health uses Pi's resolved credentials and never forwards tokens to the public catalog", async (t) => {
  await isolateHealth(t);
  const h = setup([
    { provider: "deepseek", baseUrl: "https://api.deepseek.com" },
    { provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" },
    { provider: "commandcode", baseUrl: "https://api.commandcode.ai/provider/v1" },
  ]);
  const sent = new Map();
  h.ctx.modelRegistry.getProviderAuthStatus = () => ({ configured: true, source: "stored" });
  h.ctx.modelRegistry.getApiKeyForProvider = async (provider) => ({
    deepseek: "resolved-secret", "opencode-go": "  ", commandcode: "private-cc-token",
  })[provider];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    const auth = new Headers(opts.headers).get("authorization");
    sent.set(new URL(url).host, auth === null ? "none" : auth === "Bearer resolved-secret" ? "resolved" : "unexpected");
    return Response.json({});
  });
  await h.commands.get("health").handler("", h.ctx);
  assert.equal(sent.get("api.deepseek.com"), "resolved");
  assert.equal(sent.get("opencode.ai"), "none");
  assert.equal(sent.get("api.commandcode.ai"), "none");
  assert.match(h.notifications[0], /❌ opencode-go/);
  assert.doesNotMatch(h.notifications[0], /resolved-secret|private-cc-token/);
});

test("health skips official probes for custom provider origins", async (t) => {
  await isolateHealth(t);
  const h = setup([{ provider: "deepseek", baseUrl: "https://api.deepseek.com.example.test/v1" }]);
  h.ctx.modelRegistry.getProviderAuthStatus = () => ({ configured: true, source: "models_json_key" });
  h.ctx.modelRegistry.getApiKeyForProvider = async () => "private-proxy-key";
  const hosts = [];
  t.mock.method(globalThis, "fetch", async (url) => {
    hosts.push(new URL(url).host);
    return Response.json({});
  });
  await h.commands.get("health").handler("", h.ctx);
  assert.deepEqual(hosts.sort(), ["api.commandcode.ai", "opencode.ai"]);
  assert.match(h.notifications[0], /deepseek.*自定义端点/);
});
