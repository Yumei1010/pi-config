import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import memory from "../extensions/project-memory/index.ts";

export async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-memory-test-"));
  const old = process.env.PI_CODING_AGENT_DIR;
  const agent = join(dir, "agent"), project = join(dir, "sample");
  const local = join(project, ".pi");
  const file = join(local, "memory.md"), global = join(agent, "memory.md");
  await mkdir(agent);
  await mkdir(local, { recursive: true });
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(async () => {
    await emit("session_shutdown");
    if (old === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = old;
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const events = new Map(), notices = [], prompts = [], confirmations = [], usage = [];
  let tool, command, percent = 0;
  const ctx = {
    cwd: project, hasUI: true, model: undefined, modelRegistry: {},
    sessionManager: { getSessionId: () => "test-session", getEntries: () => [] },
    getContextUsage: () => ({ percent, contextWindow: 128000 }),
    ui: {
      notify: (text) => notices.push(text),
      confirm: async (title, text) => { confirmations.push({ title, text }); return true; },
    },
  };
  memory({
    on: (name, handler) => events.set(name, handler),
    registerCommand: (name, cmd) => { if (name === "memory") command = cmd; },
    registerTool: (value) => { tool = value; },
    sendUserMessage: (message) => prompts.push(message),
    appendUsage: (record) => usage.push(record),
  });
  const emit = (type, data = {}) => events.get(type)?.({ type, ...data }, ctx);
  const run = (operation, params = {}) => tool.execute("fixture", { operation, ...params }, undefined, undefined, ctx);
  const cmd = async (args) => { await command.handler(args, ctx); return notices.at(-1); };
  const turn = async (value) => { percent = value; await emit("turn_end"); };
  const ask = async (prompt) => (await emit("before_agent_start", { messageType: "user", prompt }))?.message?.content;
  const write = (text, path = file) => writeFile(path, text);
  const read = (path = file) => readFile(path, "utf8");
  return { dir, agent, project, local, file, global, notices, prompts, confirmations, usage,
    ctx, command, tool, emit, turn, run, cmd, ask, read, write };
}
