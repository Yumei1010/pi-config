import { hashText, parseMemory } from "./document.ts";

export interface DocumentChunk {
  section: string;
  text: string;
  order: number;
  parentId: string;
  lineStart: number;
  lineEnd: number;
}

/** Keep root bullets, continuations, nested lists and fenced code together.
 * Long memories split only at line boundaries outside fences; a code block is atomic.
 */
export function extractChunks(md: string, maxChars = 1200): DocumentChunk[] {
  const { preamble, sections } = parseMemory(md);
  const result: DocumentChunk[] = [];
  for (const section of [{ key: "summary", body: preamble, startLine: 1 }, ...sections]) {
    let lines: Array<{ text: string; line: number }> = [];
    let fence: string | undefined;
    let bullet = false;
    let order = 0;
    const flush = () => {
      while (lines.length && !lines.at(-1)!.text.trim()) lines.pop();
      if (!lines.length) return;
      const whole = lines.map((item) => item.text).join("\n").replace(/^\s*(?:[-*+] |\d+[.)] )/, "").trim();
      const parentId = hashText(`${section.key}\n${whole}`);
      let part: typeof lines = [];
      let size = 0;
      let code: string | undefined;
      const emit = () => {
        const text = part.length === lines.length ? whole :
          part.map((item) => item.text).join("\n").replace(/^\s*(?:[-*+] |\d+[.)] )/, "").trim();
        if (text.length >= 2) result.push({ section: section.key, text, order: order++, parentId,
          lineStart: part[0].line, lineEnd: part.at(-1)!.line });
        part = []; size = 0;
      };
      for (const item of lines) {
        if (!code && size > 0 && size + item.text.length > maxChars) emit();
        part.push(item); size += item.text.length + 1;
        const marker = /^\s*(`{3,}|~{3,})/.exec(item.text)?.[1];
        if (marker) {
          if (!code) code = marker;
          else if (marker[0] === code[0] && marker.length >= code.length) code = undefined;
        }
      }
      if (part.length) emit();
      lines = [];
    };
    for (const [offset, text] of section.body.split(/\r?\n/).entries()) {
      const marker = /^\s*(`{3,}|~{3,})/.exec(text)?.[1];
      if (!fence && !marker) {
        if (/^#{1,6}\s/.test(text)) { flush(); bullet = false; continue; }
        const root = /^(?:[-*+]\s+|\d+[.)]\s+)/.test(text);
        if (root || (!text.trim() && !bullet)) flush();
        if (root) bullet = true;
        if (!text.trim() && !lines.length) continue;
      }
      lines.push({ text, line: section.startLine + offset });
      if (marker) {
        if (!fence) fence = marker;
        else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      }
    }
    flush();
  }
  return result;
}
