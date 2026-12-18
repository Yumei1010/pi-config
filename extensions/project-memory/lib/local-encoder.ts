import childProcess from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import manifest from "../local-model.json" with { type: "json" };

export { manifest };
export const defaultModelDir = () => join(homedir(), ".cache", "pi-project-memory", manifest.revision);
export const LOCAL_BATCH_SIZE = 8;
export interface LocalOptions { modelDir: string; pythonPath?: string; }
const runner = fileURLToPath(new URL("./local_model.py", import.meta.url));
const assetsError = "本地模型缺失或校验失败，请运行 npm run setup:memory-local";
const runtimeError = "本地推理启动失败，请检查 Python、numpy、onnxruntime 和 tokenizers";

/** A read-only diagnostic. The worker also checks SHA-256 over the exact bytes it loads. */
export async function localAssetsPresent(dir: string): Promise<boolean> {
  for (const file of manifest.files) {
    const info = await stat(join(dir, basename(file.path))).catch(() => null);
    if (!info?.isFile() || info.size !== file.size) return false;
  }
  return true;
}

interface Request {
  finish: (error?: Error, vectors?: unknown[]) => void;
  count: number;
}

function startEncoder(config: LocalOptions) {
  // Keep credentials and project-controlled Python import paths out of the child.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    /^(PATH|SYSTEMROOT|WINDIR|TEMP|TMP|TMPDIR|LOCALAPPDATA|USERPROFILE|HOME)$/i.test(name)));
  const command = config.pythonPath ?? (process.platform === "win32" ? "python" : "python3");
  const child = childProcess.spawn(command, ["-I", "-B", "-X", "utf8", "-u", runner, config.modelDir], {
    cwd: dirname(runner), env, windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"],
  });
  const lines = createInterface({ input: child.stdout });
  const pending = new Map<number, Request>();
  let sequence = 0;
  let idle: NodeJS.Timeout | undefined;
  let stopped = false;
  // A warm worker may serve the next prompt, but must not keep a short-lived CLI process alive.
  function keepAlive(active: boolean) {
    const op = active ? "ref" : "unref";
    child[op]?.();
    for (const pipe of [child.stdin, child.stdout]) {
      const socket = pipe as { ref?: () => void; unref?: () => void };
      socket[op]?.();
    }
  }
  function stop(message = "本地推理已停止") {
    if (stopped) return;
    stopped = true;
    clearTimeout(idle);
    lines.close();
    child.kill();
    for (const job of pending.values()) job.finish(new Error(message));
  }
  const failed = () => stop(runtimeError);
  child.once("error", failed);
  child.once("close", failed);
  child.stdin.on("error", failed);
  lines.on("error", failed);
  lines.on("line", (line) => {
    try {
      const reply = JSON.parse(line);
      if (reply?.error === "assets") return stop(assetsError);
      if (reply?.error === "runtime") return failed();
      if (!Number.isSafeInteger(reply?.id) || !Array.isArray(reply.vectors)) throw new Error();
      const job = pending.get(reply.id);
      if (!job) return; // A timed out request can finish while another request is pending.
      if (job.count !== reply.vectors.length) throw new Error();
      job.finish(undefined, reply.vectors);
    } catch { stop("本地模型推理失败或返回无效数据"); }
  });
  function send(texts: string[], signal: AbortSignal): Promise<unknown[]> {
    signal.throwIfAborted();
    if (pending.size >= 8) throw new Error("本地推理队列已满");
    clearTimeout(idle);
    keepAlive(true);
    const id = ++sequence;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        finish(signal.reason ?? new Error("本地推理已取消"));
        if (!pending.size) stop();
      };
      const finish = (error?: Error, vectors?: unknown[]) => {
        pending.delete(id);
        signal.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve(vectors!);
        if (!pending.size && !stopped) {
          idle = setTimeout(stop, 60_000).unref();
          keepAlive(false);
        }
      };
      pending.set(id, { finish, count: texts.length });
      signal.addEventListener("abort", cancel, { once: true });
      try { child.stdin.write(JSON.stringify({ id, texts }) + "\n"); }
      catch { failed(); }
    });
  }
  return { send, stop, get stopped() { return stopped; } };
}

let current: { key: string; worker: ReturnType<typeof startEncoder> } | undefined;

export function closeLocalEncoder() {
  current?.worker.stop();
  current = undefined;
}

export async function encodeLocal(config: LocalOptions, texts: string[], signal: AbortSignal): Promise<unknown[]> {
  signal.throwIfAborted();
  if (!texts.length || texts.length > LOCAL_BATCH_SIZE) throw new Error("本地模型批次大小无效");
  const key = JSON.stringify([config.pythonPath, config.modelDir]);
  if (current?.key !== key || current.worker.stopped) {
    closeLocalEncoder();
    current = { key, worker: startEncoder(config) };
  }
  return current.worker.send(texts.map((text) => text.slice(0, 6000)), signal);
}
