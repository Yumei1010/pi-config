import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { hashText } from "./document.ts";

interface Delivery {
  version: 1;
  fingerprint: string;
  keys: string[];
}

/** Pi's projection accounts for branching, context edits and compaction. Reuse only
 * unmodified deliveries that still contribute to the model-visible conversation. */
export class MemoryContext {
  private fallback = new Set<string>();

  reset() { this.fallback.clear(); }

  seen(ctx: ExtensionContext): ReadonlySet<string> {
    if (!ctx.sessionManager?.buildSessionProjection) return this.fallback;
    const keys = new Set<string>();
    for (const message of ctx.sessionManager.buildSessionProjection().messages) {
      if (message.role !== "custom" || message.customType !== "project-memory" || typeof message.content !== "string") continue;
      const data = message.details as Partial<Delivery> | undefined;
      if (data?.version !== 1 || !Array.isArray(data.keys) || data.fingerprint !== hashText(message.content)) continue;
      for (const key of data.keys) if (typeof key === "string" && /^[0-9a-f]{64}$/.test(key)) keys.add(key);
    }
    return keys;
  }

  deliver(content: string, keys: string[]) {
    for (const key of keys) this.fallback.add(key);
    const details: Delivery = { version: 1, fingerprint: hashText(content), keys };
    return { customType: "project-memory", content, details, display: false };
  }
}
