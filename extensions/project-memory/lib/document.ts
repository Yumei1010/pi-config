import { createHash } from "node:crypto";
export const SECTIONS = [
  "goal",
  "progress",
  "completed",
  "decisions",
  "todos",
  "files",
  "notes",
] as const;

/** section 英文名 -> 中文标题 */
export const SECTION_TITLES: Record<string, string> = {
  goal: "目标",
  progress: "当前任务",
  completed: "已完成",
  decisions: "决策",
  todos: "待办",
  files: "关键文件",
  notes: "备注",
};

export const MEMORY_TEMPLATE = `# 项目记忆

## 目标 (goal)
- 项目要达成的核心目标

## 当前任务 (progress)
- 正在进行中的任务、当前进度、遇到的问题

## 已完成 (completed)
- 已完成的阶段性事项（按时间倒序）

## 决策 (decisions)
- 重要的技术选型和设计决策（附原因）

## 待办 (todos)
- 下一步要做的事

## 关键文件 (files)
- 项目中的重要文件及其作用

## 备注 (notes)
- 其他需要记住的信息`;

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 把内容规范化成可比对的条目（去前缀 - *、压缩空白、小写） */
export function normalizeBullet(line: string): string {
  return line.replace(/^[-*\s]+/, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** 在指定 section 下追加要点；section 不存在则创建；已有的相同条目自动跳过 */
export function appendToSection(md: string, section: string, content: string): { text: string; added: number; skipped: number } {
  const title = SECTION_TITLES[section] ?? section;
  // 匹配小节标题行，例如 "## 备注 (notes)" / "## 目标 (goal)" / "## 备注"。
  // 注意：不能用 \b 收尾——JS 的 \b 基于 ASCII 词字符，中文标题（备注/目标…）
  // 后面永远不构成边界；一旦匹配失败，每次 append 都会新建一个同名小节
  // （曾把全局记忆叠成 6 个「## 备注 (notes)」）。改用「行尾 + 可选括号注解」的写法。
  const heading = `^##\\s*(?:${escapeRegExp(title)}|${escapeRegExp(section)})(?:\\s*\\([^)]*\\))?\\s*$`;
  const bulletPattern = new RegExp(heading, "m");
  const bullets = content
    .split("\n")
    .map((l) => l.replace(/^[-*\s]+/, "").trim())
    .filter(Boolean);

  const match = md.match(bulletPattern);

  // 同一章节里已有相同条目就不再添加（模型反复 append 同一件事是常见现象）
  const existing = new Set<string>();
  if (match && match.index !== undefined) {
    const rest = md.slice(match.index + match[0].length);
    const body = rest.split(/^##\s+/m)[0] ?? "";
    for (const line of body.split("\n")) {
      if (line.trim().startsWith("-")) existing.add(normalizeBullet(line));
    }
  }
  const unique = bullets.filter((bullet) => !existing.has(normalizeBullet(bullet)));
  const skipped = bullets.length - unique.length;
  if (unique.length === 0) return { text: md, added: 0, skipped };

  const inserted = unique.map((b) => `- ${b}`).join("\n");
  if (match && match.index !== undefined) {
    const insertAt = match.index + match[0].length;
    const before = md.slice(0, insertAt);
    const after = md.slice(insertAt);
    const padding = after.startsWith("\n") ? "" : "\n";
    return {
      text:
        before +
        padding +
        "\n" +
        inserted +
        (after.replace(/^\n+/, "") ? "\n\n" + after.replace(/^\n+/, "") : "\n"),
      added: unique.length,
      skipped,
    };
  }

  return {
    text: md.trimEnd() + `\n\n## ${title} (${section})\n` + inserted + "\n",
    added: unique.length,
    skipped,
  };
}

// ── 记忆解析与分段注入 ──────────────────────────────────────────

interface MemorySection {
  key: string;
  title: string;
  body: string;
  startLine: number;
}

const SECTION_KEY_BY_HEADING = (() => {
  const map = new Map<string, string>();
  for (const [key, title] of Object.entries(SECTION_TITLES)) {
    map.set(title, key);
    map.set(key, key);
  }
  return map;
})();

/** "目标 (goal)" / "goal" / "备注" → 归一的章节名 */
export function sectionKeyOf(heading: string): string {
  const trimmed = heading.trim();
  const paren = /\(([^)]+)\)\s*$/.exec(trimmed);
  const inner = paren?.[1]?.trim();
  if (inner && SECTION_KEY_BY_HEADING.has(inner)) return SECTION_KEY_BY_HEADING.get(inner) as string;
  const direct = SECTION_KEY_BY_HEADING.get(trimmed);
  if (direct) return direct;
  return (inner ?? trimmed).toLowerCase();
}

/** 按 `## ` 标题拆分记忆文件；首个标题前的导语当 preamble */
export function parseMemory(md: string): { preamble: string; sections: MemorySection[] } {
  const lines = md.split(/\r?\n/);
  const sections: MemorySection[] = [];
  const preambleLines: string[] = [];
  let current: MemorySection | undefined;

  let fence: string | undefined;
  for (const [offset, line] of lines.entries()) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    const heading = !fence && !marker ? /^##\s+(.+?)\s*$/.exec(line) : null;
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
    }
    if (heading) {
      current = { key: sectionKeyOf(heading[1]), title: heading[1].trim(), body: "", startLine: offset + 2 };
      sections.push(current);
      continue;
    }
    if (current) current.body += `${line}\n`;
    else preambleLines.push(line);
  }

  return { preamble: preambleLines.join("\n"), sections };
}

/** 去空行后的有效内容行（保留缩进与子列表） */
export function sectionLines(body: string): string[] {
  return body
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0);
}

export function formatSize(chars: number): string {
  return chars >= 1024 ? `${(chars / 1024).toFixed(1)}KB` : `${chars} 字符`;
}


export const hashText = (text: string): string => createHash("sha256").update(text).digest("hex");
