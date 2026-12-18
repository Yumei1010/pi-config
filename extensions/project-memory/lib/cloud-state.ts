import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { hashText } from "./document.ts";
import type { MemorySnapshot } from "./entries.ts";
import { atomicWrite, readText } from "./files.ts";
import { revisionOf } from "./repository.ts";
import { sourceId } from "./store.ts";

export type SyncState = "equal" | "local" | "remote" | "unknown" | "conflict" | "removed";
export const stateLabel: Record<SyncState, string> = {
  equal: "一致", local: "本地有更新", remote: "云端有更新", unknown: "冲突（首次接入，未建立共同版本）",
  conflict: "冲突（两端均有更新）", removed: "云端已移除，停止自动恢复",
};

// Git may convert line endings. The base belongs to one repository, branch, source and destination.
export const portableRevision = (s: MemorySnapshot) => revisionOf({ ...s, text: s.text.replace(/\r\n/g, "\n") });
export const baseKey = (url: string, ref: string, source: string, path: string) =>
  hashText(JSON.stringify([url, ref, sourceId(source), path]));

export function classify(local: MemorySnapshot, remote: MemorySnapshot, base?: string): SyncState {
  const a = portableRevision(local), b = portableRevision(remote);
  if (a === b) return "equal";
  // Absence is never a deletion request. Only an explicit pull can refill a cleared local file.
  if (!local.text.trim()) return "remote";
  if (!remote.text.trim()) return base ? "removed" : "local";
  if (!base) return "unknown";
  if (base === a) return "remote";
  if (base === b) return "local";
  return "conflict";
}

const path = () => join(getAgentDir(), "memory-cloud-state.json");
export type Bases = Record<string, string>;

export async function loadBases(): Promise<Bases> {
  const raw = await readText(path());
  if (!raw) return {};
  const parsed = JSON.parse(raw);
  if (parsed?.version !== 1 || !parsed.revisions || typeof parsed.revisions !== "object"
    || Array.isArray(parsed.revisions) || Object.entries(parsed.revisions).some(([k, v]) =>
      !/^[a-f0-9]{64}$/.test(k) || typeof v !== "string" || !/^[a-f0-9]{64}$/.test(v))) {
    throw new Error("云同步基线损坏，请检查 " + path());
  }
  return parsed.revisions;
}

export async function saveBases(bases: Bases) {
  await atomicWrite(path(), JSON.stringify({ version: 1, revisions: bases }, null, 2));
}
